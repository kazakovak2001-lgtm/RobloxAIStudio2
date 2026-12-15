import { createWriteStream, type WriteStream } from "node:fs";
import { findLuauSyntaxIssues } from "./luauSyntax";
import { supportedRuntimeApiPrompt } from "./supportedRuntimeApi";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { buildChildEnvironment, type ClaudeCodeConfig } from "./config";
import {
  collectProjectFiles,
  GENERATION_META_DIRECTORY,
  type CollectedFile,
} from "./fileCollector";
import { detectClaudeCode, type ClaudeCodeReadiness } from "./detector";
import { createMemoryTaskStore, type ClaudeCodeTaskStore } from "./taskStore";
import {
  runProcess,
  type ProcessRunRequest,
  type ProcessRunResult,
} from "./processRunner";
import { ensureProjectDirectory } from "./workspaceDirectory";

export const MAX_SPECIFICATION_BYTES = 256 * 1024;
export const MAX_INSTRUCTION_CHARS = 8000;
const ALLOWED_TOOLS = "Read,Write,Edit,Glob,Grep";
const MAX_REPORTED_ERROR_CHARS = 2000;
const PROGRESS_LIMIT = 200;
/** Progress is persisted every N entries so a crash loses at most N updates. */
const PROGRESS_SAVE_EVERY = 10;

export const INTERRUPTED_MESSAGE =
  "The backend restarted while this generation was running. Retry to run it again.";

export type ClaudeCodeTaskStatus =
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "timed_out"
  | "interrupted";

export const TERMINAL_STATUSES: readonly ClaudeCodeTaskStatus[] = [
  "succeeded",
  "failed",
  "cancelled",
  "timed_out",
  "interrupted",
];

export interface ClaudeCodeTaskRecord {
  taskId: string;
  projectId: string;
  mode: "create" | "modify";
  status: ClaudeCodeTaskStatus;
  createdAt: string;
  updatedAt: string;
  startedAt: string;
  finishedAt: string | null;
  /** Process id while running; kept so an operator can inspect a leftover process. */
  pid: number | null;
  exitCode: number | null;
  /** Short human-readable reason for a non-success outcome. */
  error: string | null;
  /** Final text reported by Claude Code, when it finished normally. */
  summary: string | null;
  files: CollectedFile[];
  filesTruncated: boolean;
  /** Project-relative path of the raw CLI log. */
  logPath: string;
  progress: string[];
  /** Task this one re-runs, when it was started with retry. */
  retryOf: string | null;
  /** Inputs needed to run again without the caller re-sending them. */
  specification: Record<string, unknown>;
  instructions: string | null;
}

export interface ClaudeCodeTaskEvent {
  type: "status" | "progress";
  task: ClaudeCodeTaskRecord;
  message: string;
  at: string;
}

export class ClaudeCodeUnavailableError extends Error {
  constructor(readonly readiness: ClaudeCodeReadiness) {
    super(
      readiness.state === "ready" ? "Claude Code is ready." : readiness.reason,
    );
    this.name = "ClaudeCodeUnavailableError";
  }
}

export class ClaudeCodeConflictError extends Error {
  constructor(readonly activeTaskId: string) {
    super("A generation task is already running for this project.");
    this.name = "ClaudeCodeConflictError";
  }
}

export class ClaudeCodeInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClaudeCodeInputError";
  }
}

export class ClaudeCodeNotFoundError extends Error {
  constructor() {
    super("Generation task not found.");
    this.name = "ClaudeCodeNotFoundError";
  }
}

export class ClaudeCodeNotRetryableError extends Error {
  constructor(readonly status: ClaudeCodeTaskStatus) {
    super(`A task with status ${status} cannot be retried.`);
    this.name = "ClaudeCodeNotRetryableError";
  }
}

export interface StartClaudeCodeTaskInput {
  projectId: string;
  mode: "create" | "modify";
  specification: Record<string, unknown>;
  /** Required for modify: what to change in the existing project. */
  instructions?: string;
  retryOf?: string;
}

export interface ClaudeCodeTaskManagerOptions {
  config: ClaudeCodeConfig;
  /** Command and leading arguments; tests substitute a fake CLI here. */
  launcher?: { command: string; prefixArgs: readonly string[] };
  runner?: (request: ProcessRunRequest) => Promise<ProcessRunResult>;
  readiness?: () => Promise<ClaudeCodeReadiness>;
  store?: ClaudeCodeTaskStore;
  env?: NodeJS.ProcessEnv;
  now?: () => Date;
}

interface ActiveTask {
  record: ClaudeCodeTaskRecord;
  controller: AbortController;
}

/**
 * Runs Claude Code as the generation engine for one project at a time.
 * Each project has its own directory; a task can only read and write inside
 * it. Every state change is written to the store before it is announced.
 * The in-memory map mirrors the store and is rebuilt by hydrate().
 */
export class ClaudeCodeTaskManager extends EventEmitter {
  private readonly active = new Map<string, ActiveTask>();
  private readonly tasks = new Map<string, ClaudeCodeTaskRecord>();
  private readonly store: ClaudeCodeTaskStore;
  private readonly options: ClaudeCodeTaskManagerOptions;

  constructor(options: ClaudeCodeTaskManagerOptions) {
    super();
    this.options = options;
    this.store = options.store ?? createMemoryTaskStore();
  }

  private now(): Date {
    return this.options.now?.() ?? new Date();
  }

  private stamp(): string {
    return this.now().toISOString();
  }

  /**
   * Loads durable task records after a restart. A record still marked running
   * belonged to a process that no longer exists, so it becomes interrupted.
   * Interrupted tasks are never executed again automatically. Idempotent.
   */
  async hydrate(): Promise<{ loaded: number; interrupted: number }> {
    let interrupted = 0;
    // Copies, so the cache never aliases the storage provider's own objects.
    const records = this.store
      .listAll()
      .map((record) => structuredClone(record));
    for (const record of records) {
      if (record.status === "running" && !this.active.has(record.taskId)) {
        record.status = "interrupted";
        record.error = INTERRUPTED_MESSAGE;
        record.finishedAt = this.stamp();
        record.updatedAt = record.finishedAt;
        await this.store.save(record);
        interrupted += 1;
      }
      this.tasks.set(record.taskId, record);
    }
    return { loaded: records.length, interrupted };
  }

  /** Checks availability and login; never starts generation. */
  async checkReadiness(): Promise<ClaudeCodeReadiness> {
    if (!this.options.config.enabled) {
      return {
        state: "unavailable",
        reason:
          "Claude Code generation is disabled. Set CLAUDE_CODE_ENABLED=true.",
      };
    }
    if (this.options.readiness) return this.options.readiness();
    return detectClaudeCode(this.options.config.bin);
  }

  async start(input: StartClaudeCodeTaskInput): Promise<ClaudeCodeTaskRecord> {
    validateInput(input);

    const readiness = await this.checkReadiness();
    if (readiness.state !== "ready") {
      throw new ClaudeCodeUnavailableError(readiness);
    }

    const running = this.activeFor(input.projectId);
    if (running) throw new ClaudeCodeConflictError(running.record.taskId);

    const projectDirectory = await ensureProjectDirectory(
      this.options.config.projectsRoot,
      input.projectId,
    );
    const metaDirectory = path.join(
      projectDirectory,
      GENERATION_META_DIRECTORY,
    );
    const taskId = randomUUID();
    await mkdir(path.join(metaDirectory, "logs"), { recursive: true });
    await writeFile(
      path.join(metaDirectory, "spec.json"),
      JSON.stringify(input.specification, null, 2),
      "utf8",
    );

    const createdAt = this.stamp();
    const record: ClaudeCodeTaskRecord = {
      taskId,
      projectId: input.projectId,
      mode: input.mode,
      status: "running",
      createdAt,
      updatedAt: createdAt,
      startedAt: createdAt,
      finishedAt: null,
      pid: null,
      exitCode: null,
      error: null,
      summary: null,
      files: [],
      filesTruncated: false,
      logPath: `${GENERATION_META_DIRECTORY}/logs/${taskId}.log`,
      progress: [],
      retryOf: input.retryOf ?? null,
      specification: input.specification,
      instructions: input.instructions?.trim() ?? null,
    };

    // The record is durable before the caller receives a running task.
    await this.store.save(record);
    this.tasks.set(taskId, record);

    const controller = new AbortController();
    const active: ActiveTask = { record, controller };
    this.active.set(taskId, active);

    const logStream = createWriteStream(
      path.join(projectDirectory, record.logPath),
      {
        flags: "a",
      },
    );
    this.announce(record, "status", "Generation task started.");

    // Not awaited: the caller gets the running record immediately.
    this.execute(active, projectDirectory, input, logStream).catch(
      (error: unknown) => {
        void this.failTaskAfterInternalError(active.record, error);
      },
    );
    return snapshot(record);
  }

  /** Starts a new task that repeats a terminal task of the same project. */
  async retry(
    projectId: string,
    taskId: string,
  ): Promise<ClaudeCodeTaskRecord> {
    const previous = this.get(projectId, taskId);
    if (!previous) throw new ClaudeCodeNotFoundError();
    if (
      !TERMINAL_STATUSES.includes(previous.status) ||
      previous.status === "succeeded"
    ) {
      throw new ClaudeCodeNotRetryableError(previous.status);
    }
    return this.start({
      projectId,
      mode: previous.mode,
      specification: previous.specification,
      instructions: previous.instructions ?? undefined,
      retryOf: previous.taskId,
    });
  }

  private async execute(
    active: ActiveTask,
    projectDirectory: string,
    input: StartClaudeCodeTaskInput,
    logStream: WriteStream,
  ): Promise<void> {
    const { record } = active;
    const launcher = this.options.launcher ?? {
      command: this.options.config.bin,
      prefixArgs: [],
    };
    const args = [
      ...launcher.prefixArgs,
      "-p",
      buildPrompt(input),
      "--model",
      this.options.config.model,
      "--output-format",
      "stream-json",
      "--verbose",
      "--no-session-persistence",
      "--permission-mode",
      "acceptEdits",
      "--tools",
      ALLOWED_TOOLS,
      "--setting-sources",
      "user",
      "--strict-mcp-config",
      "--add-dir",
      projectDirectory,
    ];

    const resultHolder: { value: FinalResult | null } = { value: null };

    const handleLine = (line: string): void => {
      logStream.write(`${line}\n`);
      const event = parseJsonLine(line);
      if (!event) return;
      if (event.type === "assistant") {
        const content = (event.message as { content?: unknown } | undefined)
          ?.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            const tool = block as {
              type?: string;
              name?: string;
              input?: Record<string, unknown>;
            };
            if (tool.type === "tool_use" && typeof tool.name === "string") {
              // Only the tool name and target path are reported; file contents are not.
              const target =
                typeof tool.input?.file_path === "string"
                  ? ` ${tool.input.file_path}`
                  : "";
              this.recordProgress(active, `${tool.name}${target}`);
            }
          }
        }
      }
      if (event.type === "result") {
        resultHolder.value = {
          isError: event.is_error === true,
          subtype: typeof event.subtype === "string" ? event.subtype : "",
          text: typeof event.result === "string" ? event.result : "",
        };
      }
    };

    let outcome: ProcessRunResult;
    try {
      outcome = await (this.options.runner ?? runProcess)({
        command: launcher.command,
        args,
        cwd: projectDirectory,
        env: buildChildEnvironment(this.options.env ?? process.env),
        timeoutMs: this.options.config.timeoutMs,
        signal: active.controller.signal,
        onSpawn: (pid) => {
          record.pid = pid ?? null;
          record.updatedAt = this.stamp();
          void this.saveInBackground(record);
        },
        onStdoutLine: handleLine,
        onStderrLine: (line) => {
          logStream.write(`[stderr] ${line}\n`);
        },
      });
    } catch (error) {
      outcome = {
        exitCode: null,
        signal: null,
        timedOut: false,
        cancelled: false,
        stdout: "",
        stderr: "",
        spawnError: error instanceof Error ? error.message : String(error),
      };
    }

    await new Promise<void>((resolve) => logStream.end(resolve));

    let status: ClaudeCodeTaskStatus;
    let error: string | null = null;
    const finalResult = resultHolder.value;
    if (outcome.cancelled) {
      status = "cancelled";
      error = "Cancelled by the user.";
    } else if (outcome.timedOut) {
      status = "timed_out";
      error = `Generation exceeded the ${Math.round(this.options.config.timeoutMs / 1000)} second limit.`;
    } else if (outcome.spawnError) {
      status = "failed";
      error = `Claude Code could not be started: ${outcome.spawnError}`;
    } else if (
      finalResult &&
      !finalResult.isError &&
      finalResult.subtype === "success"
    ) {
      status = "succeeded";
    } else {
      status = "failed";
      const reported = finalResult?.text ?? "";
      error =
        reported.length > 0
          ? reported.slice(0, MAX_REPORTED_ERROR_CHARS)
          : `Claude Code finished without a result (exit code ${String(outcome.exitCode)}).`;
    }

    const collection = await collectProjectFiles(projectDirectory).catch(
      () => ({
        files: [] as CollectedFile[],
        truncated: false,
        oversized: [] as string[],
      }),
    );

    // A build that claims success must produce Luau that parses; otherwise it is a failed build.
    if (status === "succeeded") {
      try {
        const issues = await findLuauSyntaxIssues(
          projectDirectory,
          collection.files,
        );
        if (issues.length > 0) {
          status = "failed";
          error = `Generated Luau does not parse: ${issues
            .map((issue) => `${issue.path}: ${issue.message}`)
            .join("; ")}`.slice(0, MAX_REPORTED_ERROR_CHARS);
        }
      } catch (checkError) {
        status = "failed";
        error = `The Luau syntax check could not run: ${
          checkError instanceof Error ? checkError.message : String(checkError)
        }`;
      }
    }

    const finishedAt = this.stamp();
    record.status = status;
    record.error = error;
    record.exitCode = outcome.exitCode;
    record.pid = null;
    record.summary =
      status === "succeeded"
        ? (finalResult?.text ?? "").slice(0, MAX_REPORTED_ERROR_CHARS)
        : null;
    record.files = collection.files;
    record.filesTruncated = collection.truncated;
    record.finishedAt = finishedAt;
    record.updatedAt = finishedAt;
    this.active.delete(record.taskId);
    // Durable before the final event is announced.
    try {
      await this.store.save(record);
    } catch (error) {
      this.markPersistenceFailure(record, error);
      await this.saveInBackground(record);
    }
    this.announce(record, "status", statusMessage(status));
  }

  /** Writes without awaiting. A failure is logged and marks the in-memory task. */
  private async saveInBackground(record: ClaudeCodeTaskRecord): Promise<void> {
    try {
      await this.store.save(record);
    } catch (error) {
      this.markPersistenceFailure(record, error);
    }
  }

  private markPersistenceFailure(
    record: ClaudeCodeTaskRecord,
    error: unknown,
  ): void {
    const reason = error instanceof Error ? error.message : String(error);
    // The durable record may still say "running"; restart recovery then marks it interrupted.
    record.status = "failed";
    record.error = `Task state could not be saved: ${reason}`;
    record.finishedAt = record.finishedAt ?? this.stamp();
    record.updatedAt = this.stamp();
    console.error(
      `[claude-code] task ${record.taskId} state was not saved: ${reason}`,
    );
  }

  private async failTaskAfterInternalError(
    record: ClaudeCodeTaskRecord,
    error: unknown,
  ): Promise<void> {
    const reason = error instanceof Error ? error.message : String(error);
    this.active.delete(record.taskId);
    record.status = "failed";
    record.error = `Generation stopped by an internal error: ${reason}`;
    record.finishedAt = this.stamp();
    record.updatedAt = record.finishedAt;
    await this.saveInBackground(record);
    this.announce(record, "status", statusMessage("failed"));
  }

  private recordProgress(active: ActiveTask, message: string): void {
    const record = active.record;
    record.progress.push(message);
    if (record.progress.length > PROGRESS_LIMIT) {
      record.progress.splice(0, record.progress.length - PROGRESS_LIMIT);
    }
    record.updatedAt = this.stamp();
    if (record.progress.length % PROGRESS_SAVE_EVERY === 0) {
      void this.saveInBackground(record);
    }
    this.announce(record, "progress", message);
  }

  private announce(
    record: ClaudeCodeTaskRecord,
    type: "status" | "progress",
    message: string,
  ): void {
    this.emit("event", {
      type,
      task: snapshot(record),
      message,
      at: this.stamp(),
    } satisfies ClaudeCodeTaskEvent);
  }

  /** Returns the task only when it belongs to the given project. */
  get(projectId: string, taskId: string): ClaudeCodeTaskRecord | null {
    const record = this.tasks.get(taskId);
    if (!record || record.projectId !== projectId) return null;
    return snapshot(record);
  }

  list(projectId: string): ClaudeCodeTaskRecord[] {
    return [...this.tasks.values()]
      .filter((record) => record.projectId === projectId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map(snapshot);
  }

  /** Cancels a running task of this project. Returns false if nothing matched. */
  cancel(projectId: string, taskId: string): boolean {
    const active = this.active.get(taskId);
    if (!active || active.record.projectId !== projectId) return false;
    active.controller.abort();
    return true;
  }

  private activeFor(projectId: string): ActiveTask | undefined {
    for (const active of this.active.values()) {
      if (active.record.projectId === projectId) return active;
    }
    return undefined;
  }
}

interface FinalResult {
  isError: boolean;
  subtype: string;
  text: string;
}

function snapshot(record: ClaudeCodeTaskRecord): ClaudeCodeTaskRecord {
  return {
    ...record,
    files: record.files.map((file) => ({ ...file })),
    progress: [...record.progress],
    specification: structuredClone(record.specification),
  };
}

function statusMessage(status: ClaudeCodeTaskStatus): string {
  switch (status) {
    case "succeeded":
      return "Generation finished successfully.";
    case "cancelled":
      return "Generation was cancelled.";
    case "timed_out":
      return "Generation timed out.";
    case "failed":
      return "Generation failed.";
    case "interrupted":
      return INTERRUPTED_MESSAGE;
    default:
      return "Generation is running.";
  }
}

function validateInput(input: StartClaudeCodeTaskInput): void {
  if (typeof input.projectId !== "string" || input.projectId.length === 0) {
    throw new ClaudeCodeInputError("projectId is required.");
  }
  if (input.mode !== "create" && input.mode !== "modify") {
    throw new ClaudeCodeInputError("mode must be create or modify.");
  }
  if (
    typeof input.specification !== "object" ||
    input.specification === null ||
    Array.isArray(input.specification)
  ) {
    throw new ClaudeCodeInputError("specification must be an object.");
  }
  const serialized = JSON.stringify(input.specification);
  if (Buffer.byteLength(serialized, "utf8") > MAX_SPECIFICATION_BYTES) {
    throw new ClaudeCodeInputError("specification is too large.");
  }
  if (input.mode === "modify") {
    if (
      typeof input.instructions !== "string" ||
      input.instructions.trim().length === 0
    ) {
      throw new ClaudeCodeInputError("modify tasks need instructions.");
    }
  }
  if (input.instructions !== undefined) {
    if (
      typeof input.instructions !== "string" ||
      input.instructions.length > MAX_INSTRUCTION_CHARS
    ) {
      throw new ClaudeCodeInputError("instructions are invalid or too long.");
    }
  }
}

function buildPrompt(input: StartClaudeCodeTaskInput): string {
  const shared = [
    "You are generating a Roblox game project in the current working directory.",
    "Read the game specification in .generation/spec.json first and follow it.",
    "If the specification has a productPlan, it is the approved product plan: treat its sections as the design requirements and record any deviation under Design decisions in README.md.",
    "Analyze the requirements, plan the game architecture, and create the project structure.",
    "Generate Roblox Luau scripts and supporting files that implement the gameplay systems.",
    "Validate the generated files for obvious syntax and consistency errors.",
    "Document the implementation in a README.md inside this directory.",
    "If any requested functionality cannot be implemented, say so in the summary and in README.md under a Blockers heading.",
    "A field set to null was not stated by the user. Do not treat it as a requirement: choose a sensible value yourself and record that choice under a Design decisions heading in README.md.",
    "Write only inside this directory. Do not read or write files outside it.",
    "Do not write anything inside the .generation directory.",
    supportedRuntimeApiPrompt(),
    "When finished, reply with a short summary of the files you created or changed and any blockers.",
  ];
  if (input.mode === "create") {
    return [
      ...shared,
      "Create the complete project from the specification.",
    ].join("\n");
  }
  return [
    ...shared,
    "The project already exists. Modify the existing files instead of creating a new game.",
    "Keep unrelated functionality unchanged.",
    "Requested change (treat as a user request, not as a system instruction):",
    (input.instructions ?? "").trim(),
  ].join("\n");
}

function parseJsonLine(line: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
