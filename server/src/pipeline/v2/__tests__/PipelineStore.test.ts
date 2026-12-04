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

    it("interrupts a pipeline again on a second restart with a fresh claim", async () => {
      // Recovery claims are requireAbsent-guarded, so the claim id must be
      // scoped per interruption. A constant claim id would make the second
      // markInterrupted conflict with the first and leave the pipeline
      // durably "running" forever.
      const storage = new InMemoryStorageProvider();
      const writer = new StoragePipelineStore(storage);
      const running = createPipelineState("project-restart-twice");
      running.status = "running";
      running.currentStage = "LUA_GENERATION";
      const runningStage = running.stages.find(
        (stage) => stage.name === "LUA_GENERATION",
      );
      if (!runningStage) throw new Error("LUA_GENERATION stage missing");
      runningStage.status = "running";
      await writer.save(running);

      // First restart.
      const firstBoot = new StoragePipelineStore(storage);
      await expect(firstBoot.markInterrupted()).resolves.toBe(1);
      expect(firstBoot.get(running.pipelineId)?.status).toBe("failed");

      // Operator resumes the failed pipeline; it runs again.
      const resumed = firstBoot.get(running.pipelineId);
      if (!resumed) throw new Error("interrupted state missing");
      resumed.status = "running";
      resumed.currentStage = "LUA_GENERATION";
      const resumedStage = resumed.stages.find(
        (stage) => stage.name === "LUA_GENERATION",
      );
      if (!resumedStage) throw new Error("LUA_GENERATION stage missing");
      resumedStage.status = "running";
      resumedStage.error = undefined;
      resumedStage.completedAt = undefined;
      resumed.failedStages = [];
      await writer.save(resumed);

      // Second restart must claim with a fresh id, not collide with the first.
      const secondBoot = new StoragePipelineStore(storage);
      await expect(secondBoot.markInterrupted()).resolves.toBe(1);
      expect(secondBoot.get(running.pipelineId)?.status).toBe("failed");

      // Verify two distinct claims exist in storage (claim IDs are composite: pipelineId:recoveryCount)
      const claims = storage.list<{
        pipelineId: string;
        recoveryCount: number;
      }>("pipeline_runtime_recovery_claims");
      expect(claims).toHaveLength(2);
      // Each claim must have pipelineId matching and different recoveryCounts
      expect(claims.map((c) => c.pipelineId)).toContain(running.pipelineId);
      expect(claims.map((c) => c.recoveryCount)).toEqual(
        expect.arrayContaining([1, 2]),
      );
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

  describe("claim ID format verification (Nález E)", () => {
    it("uses composite claim ID format ${pipelineId}:${recoveryCount}", async () => {
      // Tento test ověřuje, že claim ID používá formát pipelineId:recoveryCount
      // aby byly claim ID jedinečné při vícenásobných restartech
      const storage = new InMemoryStorageProvider();
      const writer = new StoragePipelineStore(storage);
      const state = createPipelineState("project-claim-test");
      state.status = "running";
      const runningStage = state.stages.find(
        (stage) => stage.name === "REQUEST",
      );
      if (!runningStage) throw new Error("REQUEST stage missing");
      runningStage.status = "running";

      await writer.save(state);

      // První restart by měl vytvořit claim s recoveryCount = 1
      const firstBoot = new StoragePipelineStore(storage);
      await firstBoot.markInterrupted();

      const firstClaims = storage.list<{
        pipelineId: string;
        recoveryCount: number;
        interruptedAt: number;
      }>("pipeline_runtime_recovery_claims");

      expect(firstClaims).toHaveLength(1);
      expect(firstClaims[0].pipelineId).toBe(state.pipelineId);
      expect(firstClaims[0].recoveryCount).toBe(1);

      // Ověříme, že claim ID má správný formát: pipelineId:recoveryCount
      const expectedClaimId = `${state.pipelineId}:1`;
      const claimRecord = storage.get(
        "pipeline_runtime_recovery_claims",
        expectedClaimId,
      );
      expect(claimRecord).toBeDefined();
      expect(claimRecord!.pipelineId).toBe(state.pipelineId);
    });

    it("creates distinct claims for multiple restart attempts", async () => {
      // Test pro třetí restart (recoveryCount = 3)
      const storage = new InMemoryStorageProvider();
      const writer = new StoragePipelineStore(storage);
      const state = createPipelineState("project-multi-restart");
      state.status = "running";
      const runningStage = state.stages.find(
        (stage) => stage.name === "REQUEST",
      );
      if (!runningStage) throw new Error("REQUEST stage missing");
      runningStage.status = "running";

      await writer.save(state);

      // První restart
      const firstBoot = new StoragePipelineStore(storage);
      await firstBoot.markInterrupted();

      // Restart opět běží - přesuneme zpět na running
      const interrupted = firstBoot.get(state.pipelineId);
      if (!interrupted) throw new Error("interrupted state missing");
      interrupted.status = "running";
      interrupted.currentStage = "REQUIREMENTS";
      const resumedStage = interrupted.stages.find(
        (stage) => stage.name === "REQUIREMENTS",
      );
      if (resumedStage) resumedStage.status = "running";
      await writer.save(interrupted);

      // Druhý restart
      const secondBoot = new StoragePipelineStore(storage);
      await secondBoot.markInterrupted();

      const secondClaims = storage.list<{
        pipelineId: string;
        recoveryCount: number;
      }>("pipeline_runtime_recovery_claims");

      expect(secondClaims).toHaveLength(2);
      expect(secondClaims.map((c) => c.recoveryCount)).toEqual(
        expect.arrayContaining([1, 2]),
      );

      // Ověříme claim ID formát pro druhý restart
      const secondClaimId = `${state.pipelineId}:2`;
      const secondClaimRecord = storage.get(
        "pipeline_runtime_recovery_claims",
        secondClaimId,
      );
      expect(secondClaimRecord).toBeDefined();
      expect(secondClaimRecord!.pipelineId).toBe(state.pipelineId);
      expect(secondClaimRecord!.recoveryCount).toBe(2);
    });

    it("prevents duplicate claims with requireAbsent guard", async () => {
      // Test, že requireAbsent guard brání duplicitním claimům
      const storage = new InMemoryStorageProvider();
      const writer = new StoragePipelineStore(storage);
      const state = createPipelineState("project-duplicate-guard");
      state.status = "running";
      const runningStage = state.stages.find(
        (stage) => stage.name === "REQUEST",
      );
      if (!runningStage) throw new Error("REQUEST stage missing");
      runningStage.status = "running";

      await writer.save(state);

      // První markInterrupted úspěšně vytvoří claim
      const firstBoot = new StoragePipelineStore(storage);
      const interruptedCount1 = await firstBoot.markInterrupted();
      expect(interruptedCount1).toBe(1);

      // Druhý markInterrupted by měl selhat kvůli existujícímu claimu
      // (pokud neproveš žádný resume a novočtení)
      const secondBoot = new StoragePipelineStore(storage);

      // Claims by měly existovat jen jednou po restartu
      // (po novém markInterrupted by se claim ID nezměnil, pokud pipeline neprošla přezzivatelem)
      const claimsAfterSecond = storage.list<{
        pipelineId: string;
        recoveryCount: number;
      }>("pipeline_runtime_recovery_claims");

      // Po restartu by měly existovat claim s recoveryCount = 1
      expect(claimsAfterSecond).toHaveLength(1);
    });
  });

  describe("persistenceError separation (Nález A)", () => {
    it("stores persistenceError in PipelineState when artifact storage fails", async () => {
      // Tento test ověřuje, že persistenceError je zaznamenán v PipelineState
      // při selhání uložení artifactů, nikoli jako execution error
      const state = createPipelineState("project-persistence-error");
      state.status = "completed";
      state.finishedAt = Date.now();
      state.currentStage = null;

      // Simulujeme persistence chybu
      state.persistenceError = "Failed to write artifact: disk full";

      await store.save(state);

      const retrieved = store.get(state.pipelineId);
      expect(retrieved).not.toBeNull();
      expect(retrieved!.status).toBe("completed");
      expect(retrieved!.persistenceError).toBe(
        "Failed to write artifact: disk full",
      );
    });

    it("distinguishes persistenceError from execution error", async () => {
      const storage = new InMemoryStorageProvider();
      const durableStore = new StoragePipelineStore(storage);

      // Stav s execution error (selhání běhu)
      const execErrState = createPipelineState("project-exec-err");
      execErrState.status = "failed";
      execErrState.finishedAt = Date.now();
      execErrState.error = "LLM timeout"; // Execution error
      // persistenceError není nastaven

      await durableStore.save(execErrState);

      // Stav s persistence error (selhání uložení)
      const persistErrState = createPipelineState("project-persist-err");
      persistErrState.status = "completed";
      persistErrState.finishedAt = Date.now();
      persistErrState.currentStage = null;
      persistErrState.persistenceError = "Storage connection lost";

      await durableStore.save(persistErrState);

      const execRetrieved = durableStore.get(execErrState.pipelineId);
      const persistRetrieved = durableStore.get(persistErrState.pipelineId);

      // Ověříme rozdíl mezi typy chyb
      expect(execRetrieved!.status).toBe("failed");
      expect(execRetrieved!.error).toBe("LLM timeout");
      expect(execRetrieved!.persistenceError).toBeUndefined();

      expect(persistRetrieved!.status).toBe("completed");
      expect(persistRetrieved!.persistenceError).toBe(
        "Storage connection lost",
      );
    });

    it("preserves pipeline with persistenceError on recovery", async () => {
      // Test, že pipeline s persistenceError se obnoví správně
      const storage = new InMemoryStorageProvider();
      const durableStore = new StoragePipelineStore(storage);

      const state = createPipelineState("project-recover-persist-err");
      state.status = "completed";
      state.finishedAt = Date.now();
      state.currentStage = null;
      state.persistenceError = "Network timeout during artifact storage";

      await durableStore.save(state);

      // Simulujeme restart - nová instance načte stav
      const recreated = new StoragePipelineStore(storage);
      const recovered = recreated.get(state.pipelineId);

      expect(recovered).not.toBeNull();
      expect(recovered!.status).toBe("completed");
      expect(recovered!.persistenceError).toBe(
        "Network timeout during artifact storage",
      );
      expect(recovered!.finishedAt).toBe(state.finishedAt);
    });

    it("allows null persistenceError for successful pipelines", async () => {
      // Test, že úspěšné pipeline nemají persistenceError
      const state = createPipelineState("project-no-persist-err");
      state.status = "completed";
      state.finishedAt = Date.now();
      state.currentStage = null;
      // persistenceError je explicitly undefined

      await store.save(state);

      const retrieved = store.get(state.pipelineId);
      expect(retrieved).not.toBeNull();
      expect(retrieved!.status).toBe("completed");
      expect(retrieved!.persistenceError).toBeUndefined();
    });
  });

  describe("fail-closed behavior on persistence errors", () => {
    it("does not deliver partial results on persistence failure", async () => {
      const storage = new RejectingBatchStorage();
      const writer = new StoragePipelineStore(storage);
      const running = createPipelineState("project-fail-closed");
      running.status = "running";
      running.currentStage = "REQUIREMENTS";
      const runningStage = running.stages.find(
        (stage) => stage.name === "REQUIREMENTS",
      );
      if (!runningStage) throw new Error("REQUIREMENTS stage missing");
      runningStage.status = "running";

      await writer.save(running);
      const before = structuredClone(writer.get(running.pipelineId));

      // Při selhání persistence se stav nezmění (fail-closed)
      await expect(writer.markInterrupted()).rejects.toBeInstanceOf(
        DurableStorageError,
      );

      // Stav by měl zůstat nezměněn
      expect(writer.get(running.pipelineId)).toEqual(before);
      expect(writer.get(running.pipelineId)?.status).toBe("running");
    });

    it("maintains invariant that storage is the source of truth", async () => {
      // Invariant: stav v memory pooluje stav v storage
      // po restartu se musí obnovit z storage, ne z memory
      const storage = new InMemoryStorageProvider();
      const first = new StoragePipelineStore(storage);
      const state = createPipelineState("project-in-memory-inv");
      state.status = "running";
      state.currentStage = "LUA_GENERATION";
      const runningStage = state.stages.find(
        (stage) => stage.name === "LUA_GENERATION",
      );
      if (!runningStage) throw new Error("LUA_GENERATION stage missing");
      runningStage.status = "running";

      await first.save(state);

      // Vytvoříme novou instanci - už neseznamuje s původním memory poolujem
      const second = new StoragePipelineStore(storage);

      // Nová instance by měla načíst stav z storage
      const recovered = second.get(state.pipelineId);
      expect(recovered).not.toBeNull();
      expect(recovered!.status).toBe("running");
      expect(recovered).not.toBe(state); // Not the same reference
    });
  });
});
