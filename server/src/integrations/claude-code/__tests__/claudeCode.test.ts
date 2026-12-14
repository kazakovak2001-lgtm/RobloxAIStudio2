import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, it } from "vitest";
import { buildChildEnvironment, type ClaudeCodeConfig } from "../config";
import { detectClaudeCode } from "../detector";
import { collectProjectFiles } from "../fileCollector";
import {
  ClaudeCodeConflictError,
  ClaudeCodeInputError,
  ClaudeCodeTaskManager,
  ClaudeCodeUnavailableError,
  type ClaudeCodeTaskEvent,
  type ClaudeCodeTaskRecord,
} from "../taskManager";
import {
  ensureProjectDirectory,
  resolveInsideProject,
  WorkspacePathError,
} from "../workspaceDirectory";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE_CLI = path.join(here, "fixtures", "fake-claude.mjs");
const READY = {
  state: "ready" as const,
  version: "test",
  authMethod: "claude.ai",
};

let root: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "claude-code-test-"));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

function makeConfig(
  overrides: Partial<ClaudeCodeConfig> = {},
): ClaudeCodeConfig {
  return {
    enabled: true,
    bin: "claude",
    model: "sonnet",
    projectsRoot: path.join(root, "projects"),
    timeoutMs: 20_000,
    ...overrides,
  };
}

function makeManager(
  config: ClaudeCodeConfig = makeConfig(),
): ClaudeCodeTaskManager {
  return new ClaudeCodeTaskManager({
    config,
    launcher: { command: process.execPath, prefixArgs: [FAKE_CLI] },
    readiness: async () => READY,
  });
}

/** Resolves with the final record once the task leaves the running state. */
function waitForFinal(
  manager: ClaudeCodeTaskManager,
  taskId: string,
): Promise<ClaudeCodeTaskRecord> {
  return new Promise((resolve) => {
    const listener = (event: ClaudeCodeTaskEvent): void => {
      if (event.task.taskId === taskId && event.task.status !== "running") {
        manager.off("event", listener);
        resolve(event.task);
      }
    };
    manager.on("event", listener);
  });
}

describe("Claude Code availability detection", () => {
  it("reports unavailable when the CLI cannot be started", async () => {
    const result = await detectClaudeCode("claude", async () => ({
      exitCode: null,
      signal: null,
      timedOut: false,
      cancelled: false,
      stdout: "",
      stderr: "",
      spawnError: "ENOENT",
    }));
    assert.equal(result.state, "unavailable");
  });

  it("reports unauthenticated when the login is missing", async () => {
    const result = await detectClaudeCode("claude", async (_cmd, args) => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      cancelled: false,
      stdout:
        args[0] === "--version"
          ? "2.1.0 (Claude Code)"
          : JSON.stringify({ loggedIn: false }),
      stderr: "",
    }));
    assert.equal(result.state, "unauthenticated");
  });

  it("reports ready when the login is present", async () => {
    const result = await detectClaudeCode("claude", async (_cmd, args) => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      cancelled: false,
      stdout:
        args[0] === "--version"
          ? "2.1.0 (Claude Code)"
          : JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }),
      stderr: "",
    }));
    assert.equal(result.state, "ready");
    if (result.state === "ready") assert.equal(result.authMethod, "claude.ai");
  });
});

describe("Claude Code task manager", () => {
  it("refuses to start when the engine is disabled", async () => {
    const manager = new ClaudeCodeTaskManager({
      config: makeConfig({ enabled: false }),
    });
    await assert.rejects(
      manager.start({
        projectId: "proj-disabled",
        mode: "create",
        specification: { title: "x" },
      }),
      ClaudeCodeUnavailableError,
    );
  });

  it("refuses to start when the CLI is not authenticated", async () => {
    const manager = new ClaudeCodeTaskManager({
      config: makeConfig(),
      readiness: async () => ({
        state: "unauthenticated",
        version: "t",
        reason: "Not logged in.",
      }),
    });
    await assert.rejects(
      manager.start({
        projectId: "proj-auth",
        mode: "create",
        specification: { title: "x" },
      }),
      /Not logged in/,
    );
  });

  it("runs a task to success and collects the generated files", async () => {
    const manager = makeManager();
    const events: ClaudeCodeTaskEvent[] = [];
    manager.on("event", (event: ClaudeCodeTaskEvent) => events.push(event));
    const started = await manager.start({
      projectId: "proj-success",
      mode: "create",
      specification: { __fake: "success", title: "Crystal Collector" },
    });
    assert.equal(started.status, "running");
    const final = await waitForFinal(manager, started.taskId);

    assert.equal(final.status, "succeeded");
    assert.equal(final.exitCode, 0);
    assert.equal(final.summary, "Created the project.");
    const paths = final.files.map((file) => file.path).sort();
    assert.deepEqual(paths, ["default.project.json", "src/Main.server.lua"]);
    assert.ok(!paths.some((file) => file.startsWith(".generation")));

    const progress = final.progress;
    assert.ok(progress.includes("Write src/Main.server.lua"));
    assert.ok(progress.every((entry) => !entry.includes("SECRET-BODY")));

    const log = await readFile(
      path.join(root, "projects", "proj-success", final.logPath),
      "utf8",
    );
    assert.ok(log.includes("tool_use"));
    assert.ok(events.some((event) => event.type === "progress"));
  });

  it("reports a non-zero exit without a result as failed", async () => {
    const manager = makeManager();
    const started = await manager.start({
      projectId: "proj-crash",
      mode: "create",
      specification: { __fake: "crash" },
    });
    const final = await waitForFinal(manager, started.taskId);
    assert.equal(final.status, "failed");
    assert.equal(final.exitCode, 3);
    assert.match(final.error ?? "", /exit code 3/);
  });

  it("reports an error result as failed with the reported text", async () => {
    const manager = makeManager();
    const started = await manager.start({
      projectId: "proj-error-result",
      mode: "create",
      specification: { __fake: "error_result" },
    });
    const final = await waitForFinal(manager, started.taskId);
    assert.equal(final.status, "failed");
    assert.equal(final.error, "Build step failed.");
  });

  it("times out a hanging task and kills it", async () => {
    const manager = makeManager(makeConfig({ timeoutMs: 800 }));
    const started = await manager.start({
      projectId: "proj-timeout",
      mode: "create",
      specification: { __fake: "hang" },
    });
    const final = await waitForFinal(manager, started.taskId);
    assert.equal(final.status, "timed_out", final.error ?? "no error reported");
    assert.match(final.error ?? "", /limit/);
  });

  it("cancels a running task", async () => {
    const manager = makeManager();
    const started = await manager.start({
      projectId: "proj-cancel",
      mode: "create",
      specification: { __fake: "slow" },
    });
    const finished = waitForFinal(manager, started.taskId);
    assert.equal(manager.cancel("proj-cancel", started.taskId), true);
    const final = await finished;
    assert.equal(final.status, "cancelled");
  });

  it("allows only one running task per project", async () => {
    const manager = makeManager();
    const first = await manager.start({
      projectId: "proj-duplicate",
      mode: "create",
      specification: { __fake: "slow" },
    });
    await assert.rejects(
      manager.start({
        projectId: "proj-duplicate",
        mode: "create",
        specification: { __fake: "success" },
      }),
      ClaudeCodeConflictError,
    );
    const finished = waitForFinal(manager, first.taskId);
    manager.cancel("proj-duplicate", first.taskId);
    await finished;
  });

  it("keeps projects isolated", async () => {
    const manager = makeManager();
    const started = await manager.start({
      projectId: "proj-owner",
      mode: "create",
      specification: { __fake: "slow" },
    });
    assert.equal(manager.get("proj-other", started.taskId), null);
    assert.equal(manager.cancel("proj-other", started.taskId), false);
    assert.equal(manager.list("proj-other").length, 0);
    const finished = waitForFinal(manager, started.taskId);
    manager.cancel("proj-owner", started.taskId);
    await finished;
  });

  it("modifies an existing project instead of replacing it", async () => {
    const manager = makeManager();
    const created = await manager.start({
      projectId: "proj-iterate",
      mode: "create",
      specification: { __fake: "success", title: "Crystal Collector" },
    });
    await waitForFinal(manager, created.taskId);

    const modified = await manager.start({
      projectId: "proj-iterate",
      mode: "modify",
      specification: { __fake: "modify", title: "Crystal Collector" },
      instructions: "Make the crystals glow.",
    });
    const final = await waitForFinal(manager, modified.taskId);
    assert.equal(final.status, "succeeded");
    const script = await readFile(
      path.join(root, "projects", "proj-iterate", "src", "Main.server.lua"),
      "utf8",
    );
    assert.ok(script.includes("generated"));
    assert.ok(script.includes("-- modified"));
    const files = await collectProjectFiles(
      path.join(root, "projects", "proj-iterate"),
    );
    assert.ok(files.files.some((file) => file.path === "default.project.json"));
  });

  it("rejects unsafe project ids and incomplete modify requests", async () => {
    const manager = makeManager();
    await assert.rejects(
      manager.start({
        projectId: "../escape",
        mode: "create",
        specification: {},
      }),
      WorkspacePathError,
    );
    await assert.rejects(
      manager.start({
        projectId: "proj-input",
        mode: "modify",
        specification: {},
      }),
      ClaudeCodeInputError,
    );
  });
});

describe("workspace and file safety", () => {
  it("refuses traversal and absolute paths inside a project", async () => {
    const dir = await ensureProjectDirectory(
      path.join(root, "safety"),
      "proj-safe",
    );
    await writeFile(path.join(dir, "ok.lua"), "ok");
    await assert.rejects(
      resolveInsideProject(dir, "../outside.txt"),
      WorkspacePathError,
    );
    await assert.rejects(
      resolveInsideProject(dir, path.resolve("/etc/passwd")),
      WorkspacePathError,
    );
    const resolved = await resolveInsideProject(dir, "ok.lua");
    assert.equal(path.basename(resolved), "ok.lua");
  });

  it("does not pass API key variables to the child process", () => {
    const env = buildChildEnvironment({
      PATH: "/bin",
      USERPROFILE: "C:/Users/test",
      ANTHROPIC_API_KEY: "sk-should-not-pass",
      OPENAI_API_KEY: "sk-should-not-pass",
    });
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.PATH, "/bin");
    assert.equal(env.USERPROFILE, "C:/Users/test");
  });

  it("collects no generation metadata as project output", async () => {
    const dir = await ensureProjectDirectory(
      path.join(root, "collect"),
      "proj-collect",
    );
    await writeFile(path.join(dir, "a.lua"), "a");
    await mkdir(path.join(dir, ".generation"), { recursive: true });
    await writeFile(path.join(dir, ".generation", "spec.json"), "{}");
    await writeFile(path.join(dir, "readme.md"), "r");
    const result = await collectProjectFiles(dir);
    assert.deepEqual(result.files.map((file) => file.path).sort(), [
      "a.lua",
      "readme.md",
    ]);
  });
});
