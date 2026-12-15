import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express, { type Request, type Response } from "express";
import { afterAll, beforeAll, describe, it } from "vitest";
import type { SaaSProject } from "../../../platform/projects/SaaSProjectRepository";
import type { ProjectRuntime } from "../../../routes/projects";
import {
  buildSpecification,
  createClaudeCodeRouter,
} from "../../../routes/claudeCode";
import { InMemoryStorageProvider } from "../../../platform/storage/StorageProvider";
import type { ClaudeCodeConfig } from "../config";
import { createStorageTaskStore } from "../taskStore";
import { ClaudeCodeTaskManager } from "../taskManager";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE_CLI = path.join(here, "fixtures", "fake-claude.mjs");
const READY = {
  state: "ready" as const,
  version: "test",
  authMethod: "claude.ai",
};

const PROJECTS: Record<
  string,
  { owner: string; name: string; description: string }
> = {
  "proj-route-a": {
    owner: "user-a",
    name: "FAKE:success Crystal Collector",
    description: "Collect crystals.",
  },
  "proj-route-b": {
    owner: "user-b",
    name: "FAKE:success Other game",
    description: "Another player's game.",
  },
  "proj-route-empty": { owner: "user-a", name: "Empty", description: "" },
  "proj-route-slow": {
    owner: "user-a",
    name: "FAKE:slow Slow game",
    description: "Runs until cancelled.",
  },
};

function projectFor(id: string): SaaSProject | null {
  const entry = PROJECTS[id];
  if (!entry) return null;
  return {
    id,
    ownerId: entry.owner,
    name: entry.name,
    description: entry.description,
    genre: "adventure",
    status: "draft",
    qualityScore: 0,
    generationCount: 0,
    scriptCount: 0,
    assetCount: 0,
    createdAt: 0,
    updatedAt: 0,
  };
}

/** Access stub: the caller is identified by the x-user header. */
const fakeRuntime = {
  projectRepository: { get: (id: string) => projectFor(id) },
  access: {
    requireProjectAccess: async (
      req: Request,
      res: Response,
      projectId: string,
    ) => {
      const user = req.header("x-user");
      if (PROJECTS[projectId]?.owner === user) return true;
      res.status(404).json({ success: false, error: "Project not found" });
      return false;
    },
  },
  productPlans: { get: () => null },
} as unknown as ProjectRuntime;

let root: string;
let server: http.Server;
let base: string;
let manager: ClaudeCodeTaskManager;

function configFor(enabled: boolean): ClaudeCodeConfig {
  return {
    enabled,
    bin: "claude",
    model: "sonnet",
    projectsRoot: path.join(root, "projects"),
    timeoutMs: 20_000,
  };
}

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "claude-code-routes-"));
  manager = new ClaudeCodeTaskManager({
    config: configFor(true),
    launcher: { command: process.execPath, prefixArgs: [FAKE_CLI] },
    readiness: async () => READY,
    store: createStorageTaskStore(new InMemoryStorageProvider()),
  });
  const app = express();
  app.use(express.json());
  app.use(
    "/api/projects",
    createClaudeCodeRouter({
      runtime: fakeRuntime,
      manager,
      config: configFor(true),
    }),
  );
  server = http.createServer(app);
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(root, { recursive: true, force: true });
});

async function call(
  method: string,
  url: string,
  user = "user-a",
  body?: unknown,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const response = await fetch(`${base}${url}`, {
    method,
    headers: { "x-user": user, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = (await response.json().catch(() => ({}))) as Record<
    string,
    unknown
  >;
  return { status: response.status, json };
}

async function waitUntilDone(
  projectId: string,
  taskId: string,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const { json } = await call(
      "GET",
      `/${projectId}/claude-code/tasks/${taskId}`,
    );
    const data = json.data as Record<string, unknown>;
    if (data.status !== "running") return data;
    if (Date.now() > deadline) throw new Error("task did not finish");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

describe("Claude Code HTTP routes", () => {
  it("reports readiness without exposing paths", async () => {
    const { status, json } = await call(
      "GET",
      "/proj-route-a/claude-code/status",
    );
    assert.equal(status, 200);
    const data = json.data as Record<string, unknown>;
    assert.equal(data.state, "ready");
    assert.equal(data.model, "sonnet");
    assert.equal(JSON.stringify(json).includes("projects"), false);
  });

  it("refuses Build before the project is defined", async () => {
    const { status, json } = await call(
      "POST",
      "/proj-route-empty/claude-code/tasks",
      "user-a",
      {
        mode: "create",
      },
    );
    assert.equal(status, 400);
    assert.match(String(json.error), /Define/);
  });

  it("denies another user's project as not found", async () => {
    const { status } = await call(
      "POST",
      "/proj-route-a/claude-code/tasks",
      "user-b",
      { mode: "create" },
    );
    assert.equal(status, 404);
    const list = await call("GET", "/proj-route-a/claude-code/tasks", "user-b");
    assert.equal(list.status, 404);
  });

  it("starts a create task, reports its progress and collects its files", async () => {
    const started = await call(
      "POST",
      "/proj-route-a/claude-code/tasks",
      "user-a",
      { mode: "create" },
    );
    assert.equal(started.status, 202);
    const taskId = String(
      (started.json.data as Record<string, unknown>).taskId,
    );
    assert.equal("specification" in (started.json.data as object), false);

    const final = await waitUntilDone("proj-route-a", taskId);
    assert.equal(final.status, "succeeded");
    assert.ok(
      (final.progress as string[]).includes("Write src/Main.server.lua"),
    );

    const files = await call("GET", "/proj-route-a/claude-code/files");
    const paths = (files.json.data as { files: { path: string }[] }).files.map(
      (file) => file.path,
    );
    assert.ok(paths.includes("src/Main.server.lua"));
    assert.ok(!paths.some((file) => file.startsWith(".generation")));

    const content = await call(
      "GET",
      `/proj-route-a/claude-code/files/content?path=${encodeURIComponent("src/Main.server.lua")}`,
    );
    assert.equal(content.status, 200);
    assert.match(
      String((content.json.data as { content: string }).content),
      /generated/,
    );

    const log = await call(
      "GET",
      `/proj-route-a/claude-code/tasks/${taskId}/log`,
    );
    assert.equal(log.status, 200);
    assert.ok((log.json.data as { lines: string[] }).lines.length > 0);
  });

  it("refuses traversal and internal metadata paths", async () => {
    const traversal = await call(
      "GET",
      `/proj-route-a/claude-code/files/content?path=${encodeURIComponent("../../secret.txt")}`,
    );
    assert.equal(traversal.status, 400);
    const internal = await call(
      "GET",
      `/proj-route-a/claude-code/files/content?path=${encodeURIComponent(".generation/spec.json")}`,
    );
    assert.equal(internal.status, 400);
    const absolute = await call(
      "GET",
      `/proj-route-a/claude-code/files/content?path=${encodeURIComponent(path.resolve("/etc/hosts"))}`,
    );
    assert.equal(absolute.status, 400);
  });

  it("modifies the existing project through a modify task", async () => {
    const started = await call(
      "POST",
      "/proj-route-a/claude-code/tasks",
      "user-a",
      {
        mode: "modify",
        instructions: "Make the crystals glow.",
      },
    );
    assert.equal(started.status, 202);
    const taskId = String(
      (started.json.data as Record<string, unknown>).taskId,
    );
    const final = await waitUntilDone("proj-route-a", taskId);
    assert.equal(final.status, "succeeded");
    assert.equal(final.mode, "modify");
    const content = await call(
      "GET",
      `/proj-route-a/claude-code/files/content?path=${encodeURIComponent("src/Main.server.lua")}`,
    );
    assert.match(
      String((content.json.data as { content: string }).content),
      /-- modified/,
    );
  });

  it("rejects a second task while one is running for the project", async () => {
    const first = await call(
      "POST",
      "/proj-route-slow/claude-code/tasks",
      "user-a",
      { mode: "create" },
    );
    assert.equal(first.status, 202);
    const taskId = String((first.json.data as Record<string, unknown>).taskId);
    const duplicate = await call(
      "POST",
      "/proj-route-slow/claude-code/tasks",
      "user-a",
      { mode: "create" },
    );
    assert.equal(duplicate.status, 409);
    assert.equal(duplicate.json.activeTaskId, taskId);
    const cancelled = await call(
      "POST",
      `/proj-route-slow/claude-code/tasks/${taskId}/cancel`,
      "user-a",
    );
    assert.equal(cancelled.status, 202);
    const final = await waitUntilDone("proj-route-slow", taskId);
    assert.equal(final.status, "cancelled");
  });

  it("streams status over SSE and reports cancellation", async () => {
    const started = await call(
      "POST",
      "/proj-route-slow/claude-code/tasks",
      "user-a",
      { mode: "create" },
    );
    const taskId = String(
      (started.json.data as Record<string, unknown>).taskId,
    );

    const response = await fetch(
      `${base}/proj-route-slow/claude-code/tasks/${taskId}/events`,
      {
        headers: { "x-user": "user-a" },
      },
    );
    assert.equal(response.status, 200);
    assert.match(
      String(response.headers.get("content-type")),
      /text\/event-stream/,
    );
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const cancel = await call(
      "POST",
      `/proj-route-slow/claude-code/tasks/${taskId}/cancel`,
      "user-a",
    );
    assert.equal(cancel.status, 202);

    const deadline = Date.now() + 30_000;
    while (!buffer.includes("cancelled") && Date.now() < deadline) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
    }
    await reader.cancel();
    assert.ok(
      buffer.includes("event: snapshot"),
      "snapshot event expected first",
    );
    assert.ok(
      buffer.includes('"status":"cancelled"'),
      "terminal cancelled event expected",
    );
  });

  it("refuses retry of a succeeded task", async () => {
    const list = await call("GET", "/proj-route-a/claude-code/tasks", "user-a");
    const done = (list.json.data as { taskId: string; status: string }[]).find(
      (task) => task.status === "succeeded",
    );
    assert.ok(done, "expected a succeeded task from earlier tests");
    const retry = await call(
      "POST",
      `/proj-route-a/claude-code/tasks/${done.taskId}/retry`,
      "user-a",
    );
    assert.equal(retry.status, 409);
  });

  it("returns 503 when the engine is disabled", async () => {
    const disabledManager = new ClaudeCodeTaskManager({
      config: configFor(false),
    });
    const app = express();
    app.use(express.json());
    app.use(
      "/api/projects",
      createClaudeCodeRouter({
        runtime: fakeRuntime,
        manager: disabledManager,
        config: configFor(false),
      }),
    );
    const disabledServer = http.createServer(app);
    await new Promise<void>((resolve) =>
      disabledServer.listen(0, "127.0.0.1", () => resolve()),
    );
    const port = (disabledServer.address() as AddressInfo).port;
    try {
      const response = await fetch(
        `http://127.0.0.1:${port}/api/projects/proj-route-a/claude-code/tasks`,
        {
          method: "POST",
          headers: { "x-user": "user-a", "content-type": "application/json" },
          body: JSON.stringify({ mode: "create" }),
        },
      );
      assert.equal(response.status, 503);
    } finally {
      await new Promise<void>((resolve) =>
        disabledServer.close(() => resolve()),
      );
    }
  });
});

describe("specification from Define", () => {
  it("includes the approved product plan, and null when there is none", () => {
    const project = {
      id: "proj-plan",
      ownerId: "user-a",
      name: "Crystal Collector",
      description: "Collect crystals.",
      genre: "adventure",
      status: "draft",
      qualityScore: 0,
      generationCount: 0,
      scriptCount: 0,
      assetCount: 0,
      createdAt: 0,
      updatedAt: 0,
    } as SaaSProject;
    const plan = { sections: [{ stage: "requirements" }] } as never;
    assert.deepEqual(
      (
        buildSpecification(project, {
          projectId: "proj-plan",
          version: 2,
          createdAt: "",
          updatedAt: "",
          plan,
        } as never) as { productPlan: unknown }
      ).productPlan,
      plan,
    );
    assert.equal(
      (buildSpecification(project) as { productPlan: unknown }).productPlan,
      null,
    );
  });

  it("sends unstated fields as null, never as a default requirement", () => {
    const spec = buildSpecification({
      id: "proj-spec",
      ownerId: "user-a",
      name: "Crystal Collector",
      description: "Collect crystals.",
      genre: "adventure",
      status: "draft",
      qualityScore: 0,
      generationCount: 0,
      scriptCount: 0,
      assetCount: 0,
      createdAt: 0,
      updatedAt: 0,
      gameConcept: { vision: "Collect crystals before time runs out." },
    } as SaaSProject);
    assert.equal(spec.difficulty, null);
    assert.equal(spec.players, null);
    assert.equal(spec.targetAudience, null);
    assert.equal(spec.mapEnvironment, null);
    assert.deepEqual(spec.gameConcept, {
      vision: "Collect crystals before time runs out.",
    });
    assert.equal(spec.title, "Crystal Collector");
  });
});

describe("generator runtime API constraint", () => {
  it("tells Claude Code which Roblox API the Play runtime supports", async () => {
    const { supportedRuntimeApiPrompt, SUPPORTED_RUNTIME_API } =
      await import("../supportedRuntimeApi.ts");
    const prompt = supportedRuntimeApiPrompt();
    assert.match(prompt, /Use only the Roblox API listed here/);
    for (const name of SUPPORTED_RUNTIME_API.classes) {
      assert.ok(prompt.includes(name), `prompt lists ${name}`);
    }
    assert.match(prompt, /task\.wait, RemoteEvent/);
  });
});
