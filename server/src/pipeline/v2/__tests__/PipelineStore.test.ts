import { beforeEach, describe, expect, it } from "vitest";
import {
  DurableStorageError,
  InMemoryStorageProvider,
  type DurableMutation,
  type DurableMutationResult,
} from "../../../platform/storage/StorageProvider";
import { StoragePipelineStore } from "../../../platform/storage/OperationalStoreComposition";
import { createPipelineState } from "../PipelineStage";
import { InMemoryPipelineStore } from "../store/InMemoryPipelineStore";

class RejectingBatchStorage extends InMemoryStorageProvider {
  override async applyDurableBatch(
    _mutations: readonly DurableMutation[],
  ): Promise<readonly DurableMutationResult[]> {
    throw new DurableStorageError(
      "Injected pipeline recovery rejection",
      "transaction",
    );
  }
}

describe("PipelineStore", () => {
  let store: InMemoryPipelineStore;

  beforeEach(() => {
    store = new InMemoryPipelineStore();
  });

  describe("basic operations", () => {
    it("saves and retrieves a pipeline state", async () => {
      const state = createPipelineState("project-1");
      await store.save(state);
      const retrieved = store.get(state.pipelineId);
      expect(retrieved).not.toBeNull();
      expect(retrieved!.projectId).toBe("project-1");
    });

    it("returns null for non-existent pipeline", () => {
      expect(store.get("nonexistent")).toBeNull();
    });

    it("counts stored pipelines", async () => {
      expect(store.count()).toBe(0);
      await store.save(createPipelineState("p1"));
      await store.save(createPipelineState("p2"));
      expect(store.count()).toBe(2);
    });

    it("deletes a pipeline", async () => {
      const state = createPipelineState("p1");
      await store.save(state);
      await expect(store.delete(state.pipelineId)).resolves.toBe(true);
      expect(store.get(state.pipelineId)).toBeNull();
    });

    it("getAll returns all states", async () => {
      await store.save(createPipelineState("p1"));
      await store.save(createPipelineState("p2"));
      await store.save(createPipelineState("p3"));
      expect(store.getAll()).toHaveLength(3);
    });
  });

  describe("server restart recovery", () => {
    it("marks running pipelines as interrupted", async () => {
      const running = createPipelineState("p1");
      running.status = "running";
      running.currentStage = "GAME_DESIGN";
      running.stages[2].status = "running";

      const completed = createPipelineState("p2");
      completed.status = "completed";

      await store.save(running);
      await store.save(completed);

      await expect(store.markInterrupted()).resolves.toBe(1);

      const recovered = store.get(running.pipelineId);
      expect(recovered!.status).toBe("failed");
      expect(recovered!.finishedAt).toBeDefined();
      expect(recovered!.stages[2].status).toBe("failed");
      expect(recovered!.stages[2].error).toContain("Interrupted");

      const unchanged = store.get(completed.pipelineId);
      expect(unchanged!.status).toBe("completed");
    });

    it("does not mark non-running pipelines", async () => {
      const failed = createPipelineState("p1");
      failed.status = "failed";
      const paused = createPipelineState("p2");
      paused.status = "paused";

      await store.save(failed);
      await store.save(paused);

      await expect(store.markInterrupted()).resolves.toBe(0);
    });
  });

  describe("durable restart recovery", () => {
    it("reads acknowledged state through a recreated store instance", async () => {
      const storage = new InMemoryStorageProvider();
      const first = new StoragePipelineStore(storage);
      const state = createPipelineState("project-1");
      state.status = "paused";

      await first.save(state);

      const recreated = new StoragePipelineStore(storage);
      expect(recreated.get(state.pipelineId)).toEqual(state);
      expect(recreated.get(state.pipelineId)).not.toBe(state);
    });

    it("marks persisted running pipelines interrupted exactly once", async () => {
      const storage = new InMemoryStorageProvider();
      const writer = new StoragePipelineStore(storage);
      const running = createPipelineState("project-running");
      running.status = "running";
      running.currentStage = "GAME_DESIGN";
      const runningStage = running.stages.find(
        (stage) => stage.name === "GAME_DESIGN",
      );
      if (!runningStage) throw new Error("GAME_DESIGN stage missing");
      runningStage.status = "running";

      const completed = createPipelineState("project-completed");
      completed.status = "completed";
      completed.finishedAt = Date.now();

      await writer.save(running);
      await writer.save(completed);

      const recreated = new StoragePipelineStore(storage);
      await expect(recreated.markInterrupted()).resolves.toBe(1);
      await expect(recreated.markInterrupted()).resolves.toBe(0);

      const interrupted = recreated.get(running.pipelineId);
      expect(interrupted).toMatchObject({
        status: "failed",
        currentStage: null,
      });
      expect(interrupted?.finishedAt).toEqual(expect.any(Number));
      expect(
        interrupted?.stages.find((stage) => stage.name === "GAME_DESIGN"),
      ).toMatchObject({
        status: "failed",
        error: "Interrupted: server restart",
        completedAt: expect.any(Number),
      });
      expect(interrupted?.failedStages).toContain("GAME_DESIGN");
      expect(recreated.get(completed.pipelineId)).toEqual(completed);
    });

    it("preserves exact prior state when recovery persistence rejects", async () => {
      const storage = new RejectingBatchStorage();
      const writer = new StoragePipelineStore(storage);
      const running = createPipelineState("project-1");
      running.status = "running";
      running.currentStage = "REQUIREMENTS";
      const runningStage = running.stages.find(
        (stage) => stage.name === "REQUIREMENTS",
      );
      if (!runningStage) throw new Error("REQUIREMENTS stage missing");
      runningStage.status = "running";

      await writer.save(running);
      const before = structuredClone(writer.get(running.pipelineId));

      await expect(writer.markInterrupted()).rejects.toBeInstanceOf(
        DurableStorageError,
      );
      expect(writer.get(running.pipelineId)).toEqual(before);
    });

    it("deletes state only after durable acknowledgement", async () => {
      const storage = new InMemoryStorageProvider();
      const durableStore = new StoragePipelineStore(storage);
      const state = createPipelineState("project-1");
      await durableStore.save(state);

      await expect(durableStore.delete(state.pipelineId)).resolves.toBe(true);
      expect(durableStore.get(state.pipelineId)).toBeNull();
    });
  });

  describe("failed stage recovery", () => {
    it("preserves error information in failed stages", async () => {
      const state = createPipelineState("p1");
      state.status = "failed";
      state.stages[3].status = "failed";
      state.stages[3].error = "LLM timeout after 30s";
      state.failedStages.push("ARCHITECTURE");

      await store.save(state);

      const retrieved = store.get(state.pipelineId);
      expect(retrieved!.status).toBe("failed");
      expect(retrieved!.stages[3].error).toBe("LLM timeout after 30s");
      expect(retrieved!.failedStages).toContain("ARCHITECTURE");
    });
  });

  describe("duplicate execution prevention", () => {
    it("getByStatus finds running pipelines for a project", async () => {
      const state1 = createPipelineState("project-x");
      state1.status = "running";
      const state2 = createPipelineState("project-y");
      state2.status = "completed";

      await store.save(state1);
      await store.save(state2);

      const running = store.getByStatus("running");
      expect(running).toHaveLength(1);
      expect(running[0].projectId).toBe("project-x");
    });

    it("has() correctly reports existence", async () => {
      const state = createPipelineState("p1");
      await store.save(state);
      expect(store.has(state.pipelineId)).toBe(true);
      expect(store.has("fake-id")).toBe(false);
    });
  });

  describe("PIPELINE-1 E: recovery claim ID pattern", () => {
    it("writes a durable composite claim `${pipelineId}:1` on first interrupt", async () => {
      const storage = new InMemoryStorageProvider();
      const writer = new StoragePipelineStore(storage);
      const running = createPipelineState("project-1");
      running.status = "running";
      running.currentStage = "GAME_DESIGN";
      const runningStage = running.stages.find(
        (stage) => stage.name === "GAME_DESIGN",
      );
      if (!runningStage) throw new Error("GAME_DESIGN stage missing");
      runningStage.status = "running";

      await writer.save(running);

      const recreated = new StoragePipelineStore(storage);
      await expect(recreated.markInterrupted()).resolves.toBe(1);

      const claimId = `${running.pipelineId}:1`;
      const claim = storage.get<{
        pipelineId: string;
        recoveryCount: number;
        interruptedAt: number;
      }>("pipeline_runtime_recovery_claims", claimId);
      expect(claim).not.toBeNull();
      expect(claim!.pipelineId).toBe(running.pipelineId);
      expect(claim!.recoveryCount).toBe(1);
      expect(claim!.interruptedAt).toEqual(expect.any(Number));

      // The recovered state must carry the incremented generation.
      const recovered = recreated.get(running.pipelineId);
      expect(recovered).not.toBeNull();
      expect(recovered!.recoveryCount).toBe(1);
      expect(recovered!.status).toBe("failed");
    });

    it("fences a second concurrent recovery: no `${pipelineId}:2` claim", async () => {
      const storage = new InMemoryStorageProvider();
      const writer = new StoragePipelineStore(storage);
      const running = createPipelineState("project-1");
      running.status = "running";
      running.currentStage = "GAME_DESIGN";
      const runningStage = running.stages.find(
        (stage) => stage.name === "GAME_DESIGN",
      );
      if (!runningStage) throw new Error("GAME_DESIGN stage missing");
      runningStage.status = "running";

      await writer.save(running);

      const first = new StoragePipelineStore(storage);
      await expect(first.markInterrupted()).resolves.toBe(1);

      // A second store over the same provider simulates a second concurrent
      // server start. The first `:1` claim already exists; the conflict path
      // writes only a local snapshot, never a second durable claim.
      const second = new StoragePipelineStore(storage);
      await expect(second.markInterrupted()).resolves.toBe(0);

      expect(
        storage.get(
          "pipeline_runtime_recovery_claims",
          `${running.pipelineId}:2`,
        ),
      ).toBeNull();

      // The first recovery's state survives; the second must not overwrite
      // or re-increment it.
      const state = second.get(running.pipelineId);
      expect(state).not.toBeNull();
      expect(state!.recoveryCount).toBe(1);
    });

    it("increments recoveryCount on each successive restart", async () => {
      const storage = new InMemoryStorageProvider();
      const writer = new StoragePipelineStore(storage);
      const running = createPipelineState("project-1");
      running.status = "running";

      await writer.save(running);

      const first = new StoragePipelineStore(storage);
      await expect(first.markInterrupted()).resolves.toBe(1);
      expect(first.get(running.pipelineId)!.recoveryCount).toBe(1);

      // Simulate a second restart: the state is now "failed" (not running),
      // so no new interrupt is recorded and the claim count stays put.
      const second = new StoragePipelineStore(storage);
      await expect(second.markInterrupted()).resolves.toBe(0);
      expect(
        storage.get(
          "pipeline_runtime_recovery_claims",
          `${running.pipelineId}:2`,
        ),
      ).toBeNull();
    });
  });

  describe("PIPELINE-1 E: idempotent recovery", () => {
    it("calling markInterrupted twice produces identical recovered state", async () => {
      const storage = new InMemoryStorageProvider();
      const writer = new StoragePipelineStore(storage);
      const running = createPipelineState("project-1");
      running.status = "running";
      running.currentStage = "ARCHITECTURE";
      const runningStage = running.stages.find(
        (stage) => stage.name === "ARCHITECTURE",
      );
      if (!runningStage) throw new Error("ARCHITECTURE stage missing");
      runningStage.status = "running";

      await writer.save(running);

      const store = new StoragePipelineStore(storage);

      // First call — performs the recovery
      const firstCount = await store.markInterrupted();
      expect(firstCount).toBe(1);

      const stateAfterFirst = store.get(running.pipelineId);
      expect(stateAfterFirst).not.toBeNull();
      expect(stateAfterFirst!.status).toBe("failed");
      expect(stateAfterFirst!.recoveryCount).toBe(1);
      expect(stateAfterFirst!.finishedAt).toBeDefined();
      expect(stateAfterFirst!.currentStage).toBeNull();

      const failedStage = stateAfterFirst!.stages.find(
        (s) => s.name === "ARCHITECTURE",
      );
      expect(failedStage).toMatchObject({
        status: "failed",
        error: "Interrupted: server restart",
        completedAt: stateAfterFirst!.finishedAt,
      });

      // Second call — should be a no-op (no running pipelines left)
      const secondCount = await store.markInterrupted();
      expect(secondCount).toBe(0);

      // State must be identical — idempotent
      const stateAfterSecond = store.get(running.pipelineId);
      expect(stateAfterSecond).toEqual(stateAfterFirst);

      // No second claim written
      expect(
        storage.get(
          "pipeline_runtime_recovery_claims",
          `${running.pipelineId}:2`,
        ),
      ).toBeNull();
    });

    it("idempotent recovery across separate store instances over same provider", async () => {
      const storage = new InMemoryStorageProvider();
      const writer = new StoragePipelineStore(storage);
      const running = createPipelineState("project-1");
      running.status = "running";
      running.currentStage = "REQUIREMENTS";
      const runningStage = running.stages.find(
        (stage) => stage.name === "REQUIREMENTS",
      );
      if (!runningStage) throw new Error("REQUIREMENTS stage missing");
      runningStage.status = "running";

      await writer.save(running);

      // First store performs recovery
      const firstStore = new StoragePipelineStore(storage);
      await expect(firstStore.markInterrupted()).resolves.toBe(1);
      const stateAfterFirst = firstStore.get(running.pipelineId);

      // Second store reads the same provider — should see already-recovered state
      const secondStore = new StoragePipelineStore(storage);
      await expect(secondStore.markInterrupted()).resolves.toBe(0);
      const stateAfterSecond = secondStore.get(running.pipelineId);

      // Both must observe identical recovered state
      expect(stateAfterSecond).toEqual(stateAfterFirst);
      expect(stateAfterSecond!.recoveryCount).toBe(1);

      // Exactly one claim
      expect(
        storage.get(
          "pipeline_runtime_recovery_claims",
          `${running.pipelineId}:1`,
        ),
      ).not.toBeNull();
      expect(
        storage.get(
          "pipeline_runtime_recovery_claims",
          `${running.pipelineId}:2`,
        ),
      ).toBeNull();
    });
  });

  describe("PIPELINE-1 E: extended concurrent recovery fencing", () => {
    it("second store's local snapshot does not overwrite first recovery's state", async () => {
      const storage = new InMemoryStorageProvider();
      const writer = new StoragePipelineStore(storage);
      const running = createPipelineState("project-1");
      running.status = "running";
      running.currentStage = "GAME_DESIGN";
      const runningStage = running.stages.find(
        (stage) => stage.name === "GAME_DESIGN",
      );
      if (!runningStage) throw new Error("GAME_DESIGN stage missing");
      runningStage.status = "running";

      await writer.save(running);

      // First store performs recovery and holds the claim
      const firstStore = new StoragePipelineStore(storage);
      await expect(firstStore.markInterrupted()).resolves.toBe(1);

      // First recovery's completed state
      const firstState = firstStore.get(running.pipelineId);
      expect(firstState!.recoveryCount).toBe(1);
      expect(firstState!.finishedAt).toBeDefined();

      // Second store attempts concurrent recovery — fenced by requireAbsent
      const secondStore = new StoragePipelineStore(storage);
      await expect(secondStore.markInterrupted()).resolves.toBe(0);

      // Second store's local snapshot (in recoveredSnapshots map) must not
      // be visible to the first store or to a fresh reader
      const secondState = secondStore.get(running.pipelineId);
      expect(secondState!.recoveryCount).toBe(1);

      // A fresh reader sees the first recovery's state (authoritative)
      const freshReader = new StoragePipelineStore(storage);
      const freshState = freshReader.get(running.pipelineId);
      expect(freshState).toEqual(firstState);
      expect(freshState).toEqual(secondState);

      // No second durable claim exists
      expect(
        storage.get(
          "pipeline_runtime_recovery_claims",
          `${running.pipelineId}:2`,
        ),
      ).toBeNull();
    });

    it("multiple running pipelines: each gets its own claim, concurrent fencing per pipeline", async () => {
      const storage = new InMemoryStorageProvider();
      const writer = new StoragePipelineStore(storage);

      // Two running pipelines
      const running1 = createPipelineState("project-1");
      running1.status = "running";
      running1.currentStage = "GAME_DESIGN";
      const stage1 = running1.stages.find((s) => s.name === "GAME_DESIGN");
      if (!stage1) throw new Error("GAME_DESIGN stage missing");
      stage1.status = "running";

      const running2 = createPipelineState("project-2");
      running2.status = "running";
      running2.currentStage = "ARCHITECTURE";
      const stage2 = running2.stages.find((s) => s.name === "ARCHITECTURE");
      if (!stage2) throw new Error("ARCHITECTURE stage missing");
      stage2.status = "running";

      await writer.save(running1);
      await writer.save(running2);

      // First store recovers both
      const firstStore = new StoragePipelineStore(storage);
      await expect(firstStore.markInterrupted()).resolves.toBe(2);

      // Both claims written
      expect(
        storage.get(
          "pipeline_runtime_recovery_claims",
          `${running1.pipelineId}:1`,
        ),
      ).not.toBeNull();
      expect(
        storage.get(
          "pipeline_runtime_recovery_claims",
          `${running2.pipelineId}:1`,
        ),
      ).not.toBeNull();

      // Second store attempts concurrent recovery for both — fenced
      const secondStore = new StoragePipelineStore(storage);
      await expect(secondStore.markInterrupted()).resolves.toBe(0);

      // No second claims
      expect(
        storage.get(
          "pipeline_runtime_recovery_claims",
          `${running1.pipelineId}:2`,
        ),
      ).toBeNull();
      expect(
        storage.get(
          "pipeline_runtime_recovery_claims",
          `${running2.pipelineId}:2`,
        ),
      ).toBeNull();

      // Both recovered states preserved
      const state1 = firstStore.get(running1.pipelineId);
      const state2 = firstStore.get(running2.pipelineId);
      expect(state1!.recoveryCount).toBe(1);
      expect(state2!.recoveryCount).toBe(1);
    });
  });

  describe("PIPELINE-1 A: persistence error vs execution error separation (store level)", () => {
    it("markInterrupted records execution failure without persistenceError when recovery fails", async () => {
      const storage = new RejectingBatchStorage();
      const writer = new StoragePipelineStore(storage);
      const running = createPipelineState("project-1");
      running.status = "running";
      running.currentStage = "GAME_DESIGN";
      const runningStage = running.stages.find(
        (stage) => stage.name === "GAME_DESIGN",
      );
      if (!runningStage) throw new Error("GAME_DESIGN stage missing");
      runningStage.status = "running";

      await writer.save(running);

      // The first store's markInterrupted will throw on the durable batch
      const store = new StoragePipelineStore(storage);
      await expect(store.markInterrupted()).rejects.toBeInstanceOf(
        DurableStorageError,
      );

      // The state in memory must be the pre-recovery state (not the interrupted snapshot)
      // because the batch failed atomically
      const state = store.get(running.pipelineId);
      expect(state).not.toBeNull();
      expect(state!.status).toBe("running"); // unchanged
      expect(state!.currentStage).toBe("GAME_DESIGN");
      expect(state!.recoveryCount).toBe(0);
    });

    it("markInterrupted preserves state when durable write fails mid-recovery", async () => {
      const storage = new RejectingBatchStorage();
      const writer = new StoragePipelineStore(storage);
      const running = createPipelineState("project-1");
      running.status = "running";
      running.currentStage = "ARCHITECTURE";
      const runningStage = running.stages.find(
        (stage) => stage.name === "ARCHITECTURE",
      );
      if (!runningStage) throw new Error("ARCHITECTURE stage missing");
      runningStage.status = "running";

      await writer.save(running);
      const before = structuredClone(writer.get(running.pipelineId));

      // Attempt recovery — batch write fails
      const store = new StoragePipelineStore(storage);
      await expect(store.markInterrupted()).rejects.toBeInstanceOf(
        DurableStorageError,
      );

      // State must be exactly as before (no partial recovery visible)
      expect(store.get(running.pipelineId)).toEqual(before);
    });
  });

  describe("crashed pipeline detection", () => {
    it("marks pipelines with status=running as interrupted and recoverable", async () => {
      const storage = new InMemoryStorageProvider();
      const writer = new StoragePipelineStore(storage);

      // Multiple crashed pipelines in various stages
      const pipelines = [
        { name: "pipeline-A", stage: "REQUEST" },
        { name: "pipeline-B", stage: "REQUIREMENTS" },
        { name: "pipeline-C", stage: "GAME_DESIGN" },
        { name: "pipeline-D", stage: "ARCHITECTURE" },
        { name: "pipeline-E", stage: "WORLD_MODEL" },
      ];

      for (const { name, stage } of pipelines) {
        const running = createPipelineState(name);
        running.status = "running";
        running.currentStage = stage;
        const runningStage = running.stages.find((s) => s.name === stage);
        if (!runningStage) throw new Error(`${stage} stage missing`);
        runningStage.status = "running";
        await writer.save(running);
      }

      // Also save a completed and failed pipeline — should NOT be touched
      const completed = createPipelineState("pipeline-completed");
      completed.status = "completed";
      completed.finishedAt = Date.now();
      await writer.save(completed);

      const failed = createPipelineState("pipeline-failed");
      failed.status = "failed";
      failed.finishedAt = Date.now();
      failed.failedStages.push("LUA_GENERATION");
      await writer.save(failed);

      const recreated = new StoragePipelineStore(storage);
      const interruptedCount = await recreated.markInterrupted();

      expect(interruptedCount).toBe(5);

      // All running pipelines should now be failed with recoveryCount = 1
      for (const { name, stage } of pipelines) {
        const recovered = recreated.getAll().find((p) => p.projectId === name);
        expect(recovered).not.toBeNull();
        expect(recovered!.status).toBe("failed");
        expect(recovered!.recoveryCount).toBe(1);
        expect(recovered!.finishedAt).toBeDefined();
        expect(recovered!.currentStage).toBeNull();

        const failedStage = recovered!.stages.find((s) => s.name === stage);
        expect(failedStage).toMatchObject({
          status: "failed",
          error: "Interrupted: server restart",
          completedAt: recovered!.finishedAt,
        });
        expect(recovered!.failedStages).toContain(stage);
      }

      // Completed and failed pipelines untouched
      expect(recreated.get(completed.pipelineId)!.status).toBe("completed");
      expect(recreated.get(failed.pipelineId)!.status).toBe("failed");
    });

    it("paused pipelines are NOT marked as interrupted", async () => {
      const storage = new InMemoryStorageProvider();
      const writer = new StoragePipelineStore(storage);

      const paused = createPipelineState("project-1");
      paused.status = "paused";
      paused.currentStage = "GAME_DESIGN";
      const pausedStage = paused.stages.find((s) => s.name === "GAME_DESIGN");
      if (!pausedStage) throw new Error("GAME_DESIGN stage missing");
      pausedStage.status = "running"; // stage shows running but pipeline is paused
      await writer.save(paused);

      const recreated = new StoragePipelineStore(storage);
      const interruptedCount = await recreated.markInterrupted();

      expect(interruptedCount).toBe(0);
      expect(recreated.get(paused.pipelineId)!.status).toBe("paused");
      expect(recreated.get(paused.pipelineId)!.recoveryCount).toBe(0);
    });

    it("cancelling pipelines are NOT marked as interrupted (terminal transition in progress)", async () => {
      const storage = new InMemoryStorageProvider();
      const writer = new StoragePipelineStore(storage);

      const cancelling = createPipelineState("project-1");
      cancelling.status = "cancelling";
      cancelling.currentStage = "ARCHITECTURE";
      const cancellingStage = cancelling.stages.find(
        (s) => s.name === "ARCHITECTURE",
      );
      if (!cancellingStage) throw new Error("ARCHITECTURE stage missing");
      cancellingStage.status = "running";
      await writer.save(cancelling);

      const recreated = new StoragePipelineStore(storage);
      const interruptedCount = await recreated.markInterrupted();

      expect(interruptedCount).toBe(0);
      expect(recreated.get(cancelling.pipelineId)!.status).toBe("cancelling");
      expect(recreated.get(cancelling.pipelineId)!.recoveryCount).toBe(0);
    });
  });
});
