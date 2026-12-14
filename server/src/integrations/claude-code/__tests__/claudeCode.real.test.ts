import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, it } from "vitest";
import { detectClaudeCode } from "../detector";
import { readClaudeCodeConfig } from "../config";
import {
  ClaudeCodeTaskManager,
  type ClaudeCodeTaskEvent,
  type ClaudeCodeTaskRecord,
} from "../taskManager";

/**
 * Real Claude Code execution. Uses the local subscription login and counts
 * against its usage, so it runs only when CLAUDE_CODE_REAL_TEST=1 is set:
 *   CLAUDE_CODE_REAL_TEST=1 npx vitest run --config config/testing/vitest.backend.config.ts server/src/integrations/claude-code/__tests__/claudeCode.real
 */
const enabled = process.env.CLAUDE_CODE_REAL_TEST === "1";

describe.skipIf(!enabled)("real Claude Code execution", () => {
  let root: string;

  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "claude-code-real-"));
  });

  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("detects a logged-in CLI", async () => {
    const config = readClaudeCodeConfig(
      { ...process.env, CLAUDE_CODE_ENABLED: "true" },
      root,
    );
    const readiness = await detectClaudeCode(config.bin);
    assert.equal(
      readiness.state,
      "ready",
      readiness.state === "ready" ? "" : readiness.reason,
    );
  }, 60_000);

  it(
    "generates files for a real specification",
    async () => {
      const config = readClaudeCodeConfig(
        {
          ...process.env,
          CLAUDE_CODE_ENABLED: "true",
          CLAUDE_CODE_PROJECTS_ROOT: path.join(root, "projects"),
          CLAUDE_CODE_TIMEOUT_MS: String(5 * 60 * 1000),
        },
        root,
      );
      const manager = new ClaudeCodeTaskManager({ config });
      const finished = new Promise<ClaudeCodeTaskRecord>((resolve) => {
        const listener = (event: ClaudeCodeTaskEvent): void => {
          if (event.task.status !== "running") {
            manager.off("event", listener);
            resolve(event.task);
          }
        };
        manager.on("event", listener);
      });
      const started = await manager.start({
        projectId: "proj-real-smoke",
        mode: "create",
        specification: {
          title: "Smoke test",
          instruction:
            "Create one file named smoke.lua containing a single Luau print statement.",
        },
      });
      const final = await finished;
      assert.equal(started.status, "running");
      assert.equal(final.status, "succeeded", final.error ?? "");
      assert.ok(final.files.length > 0, "expected at least one generated file");
    },
    6 * 60 * 1000,
  );
});
