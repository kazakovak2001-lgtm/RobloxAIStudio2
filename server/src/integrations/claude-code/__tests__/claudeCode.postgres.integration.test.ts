import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, it } from "vitest";
import { PostgresStorageProvider } from "../../../platform/storage/postgres/PostgresStorageProvider";
import { runMigrations } from "../../../platform/storage/postgres/migrationRunner";
import type { ClaudeCodeConfig } from "../config";
import { createStorageTaskStore } from "../taskStore";
import {
  ClaudeCodeTaskManager,
  type ClaudeCodeTaskRecord,
} from "../taskManager";

/**
 * Real PostgreSQL integration. It runs only when DATABASE_URL is set, and it
 * is NOT a substitute for the in-memory tests: it proves that task records
 * survive a provider restart on a real database.
 *   DATABASE_URL=postgresql://... npx vitest run --config config/testing/vitest.backend.config.ts server/src/integrations/claude-code/__tests__/claudeCode.postgres
 */
const databaseUrl = process.env.DATABASE_URL;
const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE_CLI = path.join(here, "fixtures", "fake-claude.mjs");

describe.skipIf(!databaseUrl)(
  "Claude Code task persistence on PostgreSQL",
  () => {
    let root: string;

    beforeAll(async () => {
      root = await mkdtemp(path.join(os.tmpdir(), "claude-code-pg-"));
      process.env.STORAGE_PROVIDER = "postgres";
      await runMigrations();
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

    it("keeps a succeeded task and its files after a provider restart", async () => {
      const first = new PostgresStorageProvider({
        connectionString: databaseUrl,
        strict: true,
      });
      await first.ready?.();
      const manager = new ClaudeCodeTaskManager({
        config: config(),
        launcher: { command: process.execPath, prefixArgs: [FAKE_CLI] },
        readiness: async () => ({
          state: "ready",
          version: "t",
          authMethod: "claude.ai",
        }),
        store: createStorageTaskStore(first),
      });
      const started = await manager.start({
        projectId: `proj-pg-${Date.now()}`,
        mode: "create",
        specification: { __fake: "success", title: "PG" },
      });
      const final = await new Promise<ClaudeCodeTaskRecord>((resolve) => {
        const listener = (event: { task: ClaudeCodeTaskRecord }) => {
          if (
            event.task.taskId === started.taskId &&
            event.task.status !== "running"
          ) {
            manager.off("event", listener as never);
            resolve(event.task);
          }
        };
        manager.on("event", listener as never);
      });
      assert.equal(final.status, "succeeded");
      await first.close();

      const second = new PostgresStorageProvider({
        connectionString: databaseUrl,
        strict: true,
      });
      await second.ready?.();
      const restarted = new ClaudeCodeTaskManager({
        config: config(),
        store: createStorageTaskStore(second),
      });
      await restarted.hydrate();
      const restored = restarted.get(final.projectId, final.taskId);
      assert.ok(restored, "task must be restored from PostgreSQL");
      assert.equal(restored.status, "succeeded");
      assert.equal(restored.files.length, final.files.length);
      assert.deepEqual(
        restored.files.map((file) => file.sha256).sort(),
        final.files.map((file) => file.sha256).sort(),
      );
      await second.close();
    }, 60_000);
  },
);
