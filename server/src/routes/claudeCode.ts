import { open, readFile } from "node:fs/promises";
import type { Request, Response } from "express";
import { Router } from "express";
import type { ProjectRuntime } from "./projects";
import type { SaaSProject } from "../platform/projects/SaaSProjectRepository";
import type { ClaudeCodeConfig } from "../integrations/claude-code/config";
import type { ProductPlanRecord } from "../productPlan/productPlanStore";
import {
  ClaudeCodeConflictError,
  ClaudeCodeInputError,
  ClaudeCodeNotFoundError,
  ClaudeCodeNotRetryableError,
  ClaudeCodeTaskManager,
  ClaudeCodeUnavailableError,
  type ClaudeCodeTaskEvent,
  type ClaudeCodeTaskRecord,
} from "../integrations/claude-code/taskManager";
import {
  collectProjectFiles,
  GENERATION_META_DIRECTORY,
} from "../integrations/claude-code/fileCollector";
import {
  ensureProjectDirectory,
  resolveInsideProject,
  WorkspacePathError,
} from "../integrations/claude-code/workspaceDirectory";

export const MAX_READABLE_FILE_BYTES = 512 * 1024;
const LOG_TAIL_LINES = 400;
const SSE_HEARTBEAT_MS = 15_000;

export interface ClaudeCodeRouterOptions {
  runtime: ProjectRuntime;
  manager: ClaudeCodeTaskManager;
  config: ClaudeCodeConfig;
}

/** Task view for the API. The stored specification is not echoed back. */
function toTaskView(
  record: ClaudeCodeTaskRecord,
): Omit<ClaudeCodeTaskRecord, "specification"> {
  const { specification: _specification, ...rest } = record;
  void _specification;
  return rest;
}

/**
 * Builds the specification that Claude Code receives from the persisted
 * project. Every Define field is included; nothing is replaced with defaults.
 */
export function buildSpecification(
  project: SaaSProject,
  productPlan: ProductPlanRecord | null = null,
): Record<string, unknown> {
  return {
    title: project.name,
    description: project.description,
    genre: project.genre,
    gameType: project.gameType ?? null,
    difficulty: project.difficulty ?? null,
    players: project.players ?? null,
    targetAudience: project.targetAudience ?? null,
    additionalRequirements: project.additionalRequirements ?? null,
    gameConcept: project.gameConcept ?? null,
    mapEnvironment: project.mapEnvironment ?? null,
    gameplayConfiguration: project.gameplayConfiguration ?? null,
    // The orchestrator hands the whole product plan to Claude Code. Missing
    // plan is null, never a generated default.
    productPlan: productPlan?.plan ?? null,
  };
}

function hasDefinedConcept(project: SaaSProject): boolean {
  const concept = project.gameConcept;
  const hasConceptText = Boolean(
    concept &&
    Object.values(concept).some(
      (value) => typeof value === "string" && value.trim().length > 0,
    ),
  );
  return hasConceptText || project.description.trim().length > 0;
}

export function createClaudeCodeRouter(
  options: ClaudeCodeRouterOptions,
): Router {
  const { runtime, manager, config } = options;
  const router = Router();

  const requireProject = async (
    req: Request,
    res: Response,
  ): Promise<SaaSProject | null> => {
    const projectId = String(req.params.projectId);
    if (!(await runtime.access.requireProjectAccess(req, res, projectId)))
      return null;
    const project = runtime.projectRepository.get(projectId);
    if (!project) {
      res.status(404).json({ success: false, error: "Project not found" });
      return null;
    }
    return project;
  };

  router.get("/:projectId/claude-code/status", async (req, res) => {
    if (!(await requireProject(req, res))) return;
    const readiness = await manager.checkReadiness();
    res.json({
      success: true,
      data: {
        enabled: config.enabled,
        model: config.model,
        state: readiness.state,
        ...(readiness.state === "ready"
          ? { version: readiness.version, authMethod: readiness.authMethod }
          : { reason: readiness.reason }),
      },
    });
  });

  router.post("/:projectId/claude-code/tasks", async (req, res) => {
    const project = await requireProject(req, res);
    if (!project) return;
    const body = (req.body ?? {}) as { mode?: unknown; instructions?: unknown };
    const mode = body.mode === undefined ? "create" : body.mode;
    if (mode !== "create" && mode !== "modify") {
      res
        .status(400)
        .json({ success: false, error: "mode must be create or modify." });
      return;
    }
    if (mode === "create" && !hasDefinedConcept(project)) {
      res.status(400).json({
        success: false,
        error:
          "Complete the Define stage (game concept or description) before Build.",
      });
      return;
    }
    if (
      mode === "modify" &&
      (typeof body.instructions !== "string" || body.instructions.trim() === "")
    ) {
      res
        .status(400)
        .json({ success: false, error: "modify tasks need instructions." });
      return;
    }
    try {
      const record = await manager.start({
        projectId: project.id,
        mode,
        specification: buildSpecification(
          project,
          runtime.productPlans.get(project.id),
        ),
        instructions:
          typeof body.instructions === "string" ? body.instructions : undefined,
      });
      res.status(202).json({ success: true, data: toTaskView(record) });
    } catch (error) {
      sendTaskError(res, error);
    }
  });

  router.get("/:projectId/claude-code/tasks", async (req, res) => {
    const project = await requireProject(req, res);
    if (!project) return;
    res.json({
      success: true,
      data: manager.list(project.id).map(toTaskView),
    });
  });

  router.get("/:projectId/claude-code/tasks/:taskId", async (req, res) => {
    const project = await requireProject(req, res);
    if (!project) return;
    const record = manager.get(project.id, String(req.params.taskId));
    if (!record) {
      res
        .status(404)
        .json({ success: false, error: "Generation task not found" });
      return;
    }
    res.json({ success: true, data: toTaskView(record) });
  });

  router.get(
    "/:projectId/claude-code/tasks/:taskId/events",
    async (req, res) => {
      const project = await requireProject(req, res);
      if (!project) return;
      const taskId = String(req.params.taskId);
      const initial = manager.get(project.id, taskId);
      if (!initial) {
        res
          .status(404)
          .json({ success: false, error: "Generation task not found" });
        return;
      }

      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      const send = (event: string, data: unknown): void => {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      send("snapshot", toTaskView(initial));
      if (initial.status !== "running") {
        res.end();
        return;
      }

      const listener = (event: ClaudeCodeTaskEvent): void => {
        if (event.task.projectId !== project.id || event.task.taskId !== taskId)
          return;
        send(event.type, {
          message: event.message,
          at: event.at,
          task: toTaskView(event.task),
        });
        if (event.task.status !== "running") {
          cleanup();
          res.end();
        }
      };
      const heartbeat = setInterval(
        () => res.write(": keep-alive\n\n"),
        SSE_HEARTBEAT_MS,
      );
      const cleanup = (): void => {
        clearInterval(heartbeat);
        manager.off("event", listener);
      };
      manager.on("event", listener);
      req.on("close", cleanup);
    },
  );

  router.post(
    "/:projectId/claude-code/tasks/:taskId/cancel",
    async (req, res) => {
      const project = await requireProject(req, res);
      if (!project) return;
      const taskId = String(req.params.taskId);
      if (!manager.cancel(project.id, taskId)) {
        res.status(409).json({ success: false, error: "Task is not running." });
        return;
      }
      res
        .status(202)
        .json({ success: true, data: { taskId, cancelRequested: true } });
    },
  );

  router.post(
    "/:projectId/claude-code/tasks/:taskId/retry",
    async (req, res) => {
      const project = await requireProject(req, res);
      if (!project) return;
      try {
        const record = await manager.retry(
          project.id,
          String(req.params.taskId),
        );
        res.status(202).json({ success: true, data: toTaskView(record) });
      } catch (error) {
        sendTaskError(res, error);
      }
    },
  );

  router.get("/:projectId/claude-code/tasks/:taskId/log", async (req, res) => {
    const project = await requireProject(req, res);
    if (!project) return;
    const record = manager.get(project.id, String(req.params.taskId));
    if (!record) {
      res
        .status(404)
        .json({ success: false, error: "Generation task not found" });
      return;
    }
    try {
      const directory = await ensureProjectDirectory(
        config.projectsRoot,
        project.id,
      );
      const logPath = await resolveInsideProject(directory, record.logPath);
      const text = await readFile(logPath, "utf8");
      const lines = text.split(/\r?\n/).filter((line) => line.length > 0);
      res.json({
        success: true,
        data: {
          taskId: record.taskId,
          lines: lines.slice(-LOG_TAIL_LINES),
          totalLines: lines.length,
        },
      });
    } catch (error) {
      sendPathError(res, error);
    }
  });

  router.get("/:projectId/claude-code/files", async (req, res) => {
    const project = await requireProject(req, res);
    if (!project) return;
    try {
      const directory = await ensureProjectDirectory(
        config.projectsRoot,
        project.id,
      );
      const collected = await collectProjectFiles(directory);
      res.json({ success: true, data: collected });
    } catch (error) {
      sendPathError(res, error);
    }
  });

  router.get("/:projectId/claude-code/files/content", async (req, res) => {
    const project = await requireProject(req, res);
    if (!project) return;
    const relative = typeof req.query.path === "string" ? req.query.path : "";
    if (
      relative.split(/[\\/]/).includes(GENERATION_META_DIRECTORY) ||
      relative.split(/[\\/]/).includes("..")
    ) {
      res
        .status(400)
        .json({ success: false, error: "This path is not readable." });
      return;
    }
    try {
      const directory = await ensureProjectDirectory(
        config.projectsRoot,
        project.id,
      );
      const target = await resolveInsideProject(directory, relative);
      // One open handle: the type and size checked are the bytes read, so the
      // file cannot be swapped between the check and the read.
      const handle = await open(target, "r");
      try {
        const info = await handle.stat();
        if (!info.isFile()) {
          res
            .status(400)
            .json({ success: false, error: "Path is not a file." });
          return;
        }
        if (info.size > MAX_READABLE_FILE_BYTES) {
          res
            .status(413)
            .json({ success: false, error: "File is too large to display." });
          return;
        }
        const content = await handle.readFile({ encoding: "utf8" });
        res.json({
          success: true,
          data: {
            path: relative.replace(/\\/g, "/"),
            sizeBytes: info.size,
            content,
          },
        });
      } finally {
        await handle.close();
      }
    } catch (error) {
      sendPathError(res, error);
    }
  });

  return router;
}

function sendTaskError(res: Response, error: unknown): void {
  if (error instanceof ClaudeCodeUnavailableError) {
    res.status(503).json({
      success: false,
      error: error.message,
      state: error.readiness.state,
    });
    return;
  }
  if (error instanceof ClaudeCodeConflictError) {
    res.status(409).json({
      success: false,
      error: error.message,
      activeTaskId: error.activeTaskId,
    });
    return;
  }
  if (
    error instanceof ClaudeCodeInputError ||
    error instanceof WorkspacePathError
  ) {
    res.status(400).json({ success: false, error: error.message });
    return;
  }
  if (error instanceof ClaudeCodeNotFoundError) {
    res.status(404).json({ success: false, error: error.message });
    return;
  }
  if (error instanceof ClaudeCodeNotRetryableError) {
    res.status(409).json({ success: false, error: error.message });
    return;
  }
  res.status(500).json({ success: false, error: "Generation request failed." });
}

function sendPathError(res: Response, error: unknown): void {
  if (error instanceof WorkspacePathError) {
    res.status(400).json({ success: false, error: error.message });
    return;
  }
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === "ENOENT") {
    res.status(404).json({ success: false, error: "File not found." });
    return;
  }
  res.status(500).json({ success: false, error: "File request failed." });
}
