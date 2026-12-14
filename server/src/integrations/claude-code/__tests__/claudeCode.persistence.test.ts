import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, it } from "vitest";
import { InMemoryStorageProvider } from "../../../platform/storage/StorageProvider";
import type { ClaudeCodeConfig } from "../config";
import { createStorageTaskStore } from "../taskStore";
import {
  ClaudeCodeConflictError,
  ClaudeCodeNotRetryableError,
  ClaudeCodeTaskManager,
  INTERRUPTED_MESSAGE,
  type ClaudeCodeTaskEvent,
  type ClaudeCodeTaskRecord,
} from "../taskManager";
import { runProcess } from "../processRunner";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { ClaudeCodeTaskStore } from "../taskStore";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE_CLI = path.join(here, "fixtures", "fake-claude.mjs");
const READY = {
  state: "ready" as const,
  version: "test",
  authMethod: "claude.ai",
};

let root: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "claude-code-persist-"));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

function config(): ClaudeCodeConfig {
  return {
    enabled: true,
    bin: "claude",
    model: "sonnet",
    projectsRoot: path.join(root, "projects"),
    timeoutMs: 20_000,
  };
}

/** A manager bound to shared durable storage, as after a process restart. */
function managerOn(
  storage: InMemoryStorageProvider,
  runner = runProcess,
): ClaudeCodeTaskManager {
  return new ClaudeCodeTaskManager({
    config: config(),
    launcher: { command: process.execPath, prefixArgs: [FAKE_CLI] },
    readiness: async () => READY,
    store: createStorageTaskStore(storage),
    runner,
  });
}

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

describe("generation task persistence", () => {
  it("restores completed tasks with their files after a restart", async () => {
    const storage = new InMemoryStorageProvider();
    const first = managerOn(storage);
    const started = await first.start({
      projectId: "proj-persist-done",
      mode: "create",
      specification: { __fake: "success", title: "Persist" },
    });
    const finished = await waitForFinal(first, started.taskId);
    assert.equal(finished.status, "succeeded");

    const restarted = managerOn(storage);
    const summary = await restarted.hydrate();
    assert.equal(summary.interrupted, 0);
    const restored = restarted.get("proj-persist-done", started.taskId);
    assert.ok(restored);
    assert.equal(restored.status, "succeeded");
    assert.deepEqual(restored.files.map((file) => file.path).sort(), [
      "default.project.json",
      "src/Main.server.lua",
    ]);
    assert.equal(restored.mode, "create");
    assert.ok(restored.createdAt && restored.updatedAt);
  });

  it("marks tasks that were running at restart as interrupted and does not run them again", async () => {
    const storage = new InMemoryStorageProvider();
    const first = managerOn(storage);
    const started = await first.start({
      projectId: "proj-persist-crash",
      mode: "create",
      specification: { __fake: "slow", title: "Crash" },
    });

    // Simulate a restart: a second manager on the same storage never saw the task run.
    let runnerCalls = 0;
    const countingRunner: typeof runProcess = async (request) => {
      runnerCalls += 1;
      return runProcess(request);
    };
    const restarted = managerOn(storage, countingRunner);
    const summary = await restarted.hydrate();
    assert.equal(summary.interrupted, 1);
    assert.equal(runnerCalls, 0, "hydrate must not execute interrupted work");

    const interrupted = restarted.get("proj-persist-crash", started.taskId);
    assert.ok(interrupted);
    assert.equal(interrupted.status, "interrupted");
    assert.equal(interrupted.error, INTERRUPTED_MESSAGE);

    // Idempotent: a second recovery changes nothing.
    const again = await managerOn(storage).hydrate();
    assert.equal(again.interrupted, 0);

    // Stop the original process started before the simulated crash.
    const finished = waitForFinal(first, started.taskId);
    first.cancel("proj-persist-crash", started.taskId);
    await finished;
  });

  it("retries an interrupted task explicitly and links it to the original", async () => {
    const storage = new InMemoryStorageProvider();
    const first = managerOn(storage);
    const started = await first.start({
      projectId: "proj-persist-retry",
      mode: "create",
      specification: { __fake: "slow", title: "Retry" },
    });
    const finishedOriginal = waitForFinal(first, started.taskId);

    const restarted = managerOn(storage);
    await restarted.hydrate();
    const retried = await restarted.retry("proj-persist-retry", started.taskId);
    assert.equal(retried.retryOf, started.taskId);
    assert.notEqual(retried.taskId, started.taskId);
    // The stored spec is reused, so the retry runs the same slow mode and is cancelled here.
    const retriedFinal = waitForFinal(restarted, retried.taskId);
    restarted.cancel("proj-persist-retry", retried.taskId);
    assert.equal((await retriedFinal).status, "cancelled");

    first.cancel("proj-persist-retry", started.taskId);
    await finishedOriginal;
  });

  it("refuses to retry a succeeded task", async () => {
    const storage = new InMemoryStorageProvider();
    const manager = managerOn(storage);
    const started = await manager.start({
      projectId: "proj-persist-no-retry",
      mode: "create",
      specification: { __fake: "success", title: "Done" },
    });
    await waitForFinal(manager, started.taskId);
    await assert.rejects(
      manager.retry("proj-persist-no-retry", started.taskId),
      ClaudeCodeNotRetryableError,
    );
  });

  it("keeps tasks of other projects invisible after restart", async () => {
    const storage = new InMemoryStorageProvider();
    const first = managerOn(storage);
    const started = await first.start({
      projectId: "proj-owner-a",
      mode: "create",
      specification: { __fake: "success", title: "A" },
    });
    await waitForFinal(first, started.taskId);

    const restarted = managerOn(storage);
    await restarted.hydrate();
    assert.equal(restarted.get("proj-owner-b", started.taskId), null);
    assert.equal(restarted.list("proj-owner-b").length, 0);
    assert.equal(restarted.list("proj-owner-a").length, 1);
  });

  it("keeps one running task per project across the store", async () => {
    const storage = new InMemoryStorageProvider();
    const manager = managerOn(storage);
    const first = await manager.start({
      projectId: "proj-persist-dup",
      mode: "create",
      specification: { __fake: "slow", title: "Dup" },
    });
    await assert.rejects(
      manager.start({
        projectId: "proj-persist-dup",
        mode: "create",
        specification: { __fake: "success", title: "Dup" },
      }),
      ClaudeCodeConflictError,
    );
    const finished = waitForFinal(manager, first.taskId);
    manager.cancel("proj-persist-dup", first.taskId);
    await finished;
  });

  it("never reports success when the final state cannot be saved", async () => {
    const storage = new InMemoryStorageProvider();
    const real = createStorageTaskStore(storage);
    const failingStore: ClaudeCodeTaskStore = {
      async save(record) {
        if (record.status === "succeeded") throw new Error("disk unavailable");
        return real.save(record);
      },
      listAll: () => real.listAll(),
    };
    const manager = new ClaudeCodeTaskManager({
      config: config(),
      launcher: { command: process.execPath, prefixArgs: [FAKE_CLI] },
      readiness: async () => READY,
      store: failingStore,
    });
    const started = await manager.start({
      projectId: "proj-persist-save-fail",
      mode: "create",
      specification: { __fake: "success", title: "Save fail" },
    });
    const final = await waitForFinal(manager, started.taskId);
    assert.equal(final.status, "failed");
    assert.match(final.error ?? "", /could not be saved: disk unavailable/);
    // The durable copy still reflects the last state written before the failure.
    const durable = real
      .listAll()
      .find((record) => record.taskId === started.taskId);
    assert.notEqual(durable?.status, "succeeded");
  });

  it("records a SHA-256 for every collected file", async () => {
    const manager = makeManagerForHashes();
    const started = await manager.start({
      projectId: "proj-persist-hash",
      mode: "create",
      specification: { __fake: "success", title: "Hash" },
    });
    const final = await waitForFinal(manager, started.taskId);
    assert.equal(final.status, "succeeded");
    const projectDir = path.join(root, "projects", "proj-persist-hash");
    for (const file of final.files) {
      const bytes = await readFile(path.join(projectDir, file.path));
      assert.equal(
        file.sha256,
        createHash("sha256").update(bytes).digest("hex"),
      );
      assert.equal(file.sizeBytes, bytes.length);
    }
  });
});

function makeManagerForHashes(): ClaudeCodeTaskManager {
  return new ClaudeCodeTaskManager({
    config: config(),
    launcher: { command: process.execPath, prefixArgs: [FAKE_CLI] },
    readiness: async () => READY,
    store: createStorageTaskStore(new InMemoryStorageProvider()),
  });
}
