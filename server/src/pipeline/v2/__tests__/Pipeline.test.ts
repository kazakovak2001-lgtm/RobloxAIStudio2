import { describe, expect, it, vi } from "vitest";
import { PipelineEngine } from "../PipelineEngine";
import { PipelineEventEmitterV2 } from "../PipelineEvents";
import {
  STAGE_ORDER,
  STAGE_AGENT_MAP,
  createPipelineState,
  type PipelineState,
} from "../PipelineStage";
import type { PipelineEventData } from "../PipelineEvents";
import { InMemoryPipelineStore } from "../store/InMemoryPipelineStore";

const mockExecutor = async (
  agentId: string,
  input: Record<string, unknown>,
) => {
  return {
    [`${agentId}_result`]: "generated",
    inputKeys: Object.keys(input).length,
  };
};

const failingExecutor = async (
  agentId: string,
  _input: Record<string, unknown>,
) => {
  if (agentId === "lua_generator") throw new Error("Lua generation failed");
  return { [`${agentId}_result`]: "ok" };
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

class DeferredRecoveryStore extends InMemoryPipelineStore {
  readonly recovery = deferred();
  recoveryCalls = 0;

  override async markInterrupted(): Promise<number> {
    this.recoveryCalls += 1;
    await this.recovery.promise;
    return 0;
  }
}

describe("PipelineEngine", () => {
  it("runs complete pipeline successfully", async () => {
    const engine = new PipelineEngine();
    const result = await engine.run(
      "proj-1",
      { name: "Test", genre: "obby" },
      mockExecutor,
    );
    expect(result.state.status).toBe("completed");
    expect(result.state.completedStages.length).toBe(STAGE_ORDER.length);
    expect(result.state.failedStages.length).toBe(0);
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("stops on failure and records failed stage", async () => {
    const engine = new PipelineEngine();
    const result = await engine.run(
      "proj-1",
      { name: "Fail" },
      failingExecutor,
    );
    expect(result.state.status).toBe("failed");
    expect(result.state.failedStages).toContain("LUA_GENERATION");
    expect(result.state.completedStages).toContain("REQUIREMENTS");
    expect(result.state.completedStages).not.toContain("LUA_GENERATION");
  });

  it("resumes from failed stage", async () => {
    const engine = new PipelineEngine();
    const failResult = await engine.run(
      "proj-1",
      { name: "Resume" },
      failingExecutor,
    );
    expect(failResult.state.status).toBe("failed");

    const resumed = await engine.resume(
      failResult.state.pipelineId,
      { name: "Resume" },
      mockExecutor,
    );
    expect(resumed).not.toBeNull();
    expect(resumed!.state.status).toBe("completed");
    expect(resumed!.state.completedStages.length).toBe(STAGE_ORDER.length);
  });

  it("emits events for all stages", async () => {
    const engine = new PipelineEngine();
    const events: PipelineEventData[] = [];
    engine.onEvent((e) => events.push(e));
    await engine.run("proj-1", { name: "Events" }, mockExecutor);
    expect(events.some((e) => e.type === "pipeline.started")).toBe(true);
    expect(events.some((e) => e.type === "pipeline.completed")).toBe(true);
    expect(events.filter((e) => e.type === "stage.completed").length).toBe(
      STAGE_ORDER.length,
    );
  });

  it("blocks pipeline mutation until startup recovery completes", async () => {
    const store = new DeferredRecoveryStore();
    const engine = new PipelineEngine({ store });
    let executed = false;

    const start = engine.startAsync(
      "recovery-blocked-project",
      { name: "Recovery blocked" },
      async () => {
        executed = true;
        return { generated: true };
      },
    );
    await Promise.resolve();
    await Promise.resolve();

    expect(store.recoveryCalls).toBe(1);
    expect(engine.runCount).toBe(0);
    expect(executed).toBe(false);

    store.recovery.resolve();
    const pipelineId = await start;
    await vi.waitFor(() => expect(executed).toBe(true));

    expect(pipelineId).toMatch(/^pipeline-/);
    expect(engine.runCount).toBe(1);
  });

  it("does not publish or execute before start reservation acknowledgement", async () => {
    const engine = new PipelineEngine();
    const reservation = deferred();
    let executed = false;

    const start = engine.startAsync(
      "reserved-project",
      { name: "Reserved" },
      async () => {
        executed = true;
        return { generated: true };
      },
      async () => reservation.promise,
    );
    await Promise.resolve();
    await Promise.resolve();

    expect(engine.runCount).toBe(0);
    expect(executed).toBe(false);

    reservation.resolve();
    const pipelineId = await start;
    await vi.waitFor(() => expect(executed).toBe(true));

    expect(pipelineId).toMatch(/^pipeline-/);
    expect(engine.runCount).toBe(1);
  });

  it("does not launch a pipeline when start reservation rejects", async () => {
    const engine = new PipelineEngine();
    let executed = false;

    await expect(
      engine.startAsync(
        "rejected-project",
        { name: "Rejected" },
        async () => {
          executed = true;
          return { generated: true };
        },
        async () => {
          throw new Error("injected reservation rejection");
        },
      ),
    ).rejects.toThrow("injected reservation rejection");

    expect(engine.runCount).toBe(0);
    expect(executed).toBe(false);
  });

  it("shares one reservation across concurrent starts for a project", async () => {
    const engine = new PipelineEngine();
    await engine.ready();
    const reservation = deferred();
    let reservationCalls = 0;

    const reserve = async () => {
      reservationCalls += 1;
      await reservation.promise;
    };
    const first = engine.startAsync(
      "concurrent-project",
      { name: "Concurrent" },
      mockExecutor,
      reserve,
    );
    const second = engine.startAsync(
      "concurrent-project",
      { name: "Concurrent" },
      mockExecutor,
      reserve,
    );
    await Promise.resolve();

    expect(reservationCalls).toBe(1);
    expect(engine.runCount).toBe(0);

    reservation.resolve();
    const [firstPipelineId, secondPipelineId] = await Promise.all([
      first,
      second,
    ]);

    expect(secondPipelineId).toBe(firstPipelineId);
    expect(engine.runCount).toBe(1);
  });
});

describe("PipelineStage", () => {
  it("has correct stage order", () => {
    expect(STAGE_ORDER[0]).toBe("REQUEST");
    expect(STAGE_ORDER[STAGE_ORDER.length - 1]).toBe("EXPORT");
    expect(STAGE_ORDER.length).toBe(14);
    // NOVELTY-1 derives a structural fingerprint from the world model, so it
    // must sit after it. Nothing downstream reads it — it is advisory — but a
    // stage that ran before its own input would produce a fingerprint of
    // whatever the previous run left behind.
    expect(STAGE_ORDER.indexOf("GAME_DNA")).toBeGreaterThan(
      STAGE_ORDER.indexOf("WORLD_MODEL"),
    );
    // WORLD-1A derives a world model from earlier claims, so it must sit after
    // the stages that make them and before the validation that checks them.
    expect(STAGE_ORDER.indexOf("WORLD_MODEL")).toBeGreaterThan(
      STAGE_ORDER.indexOf("ARCHITECTURE"),
    );
    expect(STAGE_ORDER.indexOf("WORLD_MODEL")).toBeLessThan(
      STAGE_ORDER.indexOf("VALIDATION"),
    );
    // SECREVIEW-1 reviews generated Lua, so it must sit after the stage that
    // produces it and before the export that ships it.
    expect(STAGE_ORDER.indexOf("SECURITY_REVIEW")).toBeGreaterThan(
      STAGE_ORDER.indexOf("LUA_GENERATION"),
    );
    expect(STAGE_ORDER.indexOf("SECURITY_REVIEW")).toBeLessThan(
      STAGE_ORDER.indexOf("EXPORT"),
    );
  });

  it("maps agents correctly", () => {
    expect(STAGE_AGENT_MAP.REQUIREMENTS).toBe("requirements");
    expect(STAGE_AGENT_MAP.LUA_GENERATION).toBe("lua_generator");
    expect(STAGE_AGENT_MAP.REQUEST).toBeNull();
    expect(STAGE_AGENT_MAP.EXPORT).toBeNull();
  });

  it("creates valid initial state", () => {
    const state = createPipelineState("proj-1");
    expect(state.pipelineId).toMatch(/^pipeline-/);
    expect(state.status).toBe("pending");
    expect(state.stages.length).toBe(14);
    expect(state.completedStages).toHaveLength(0);
    expect(state.recoveryCount).toBe(0);
  });
});

describe("PipelineEventEmitterV2", () => {
  it("emits and records events", () => {
    const emitter = new PipelineEventEmitterV2();
    const received: PipelineEventData[] = [];
    emitter.on((e) => received.push(e));
    emitter.emit({
      type: "pipeline.started",
      pipelineId: "p1",
      projectId: "proj",
      timestamp: Date.now(),
    });
    expect(received.length).toBe(1);
    expect(emitter.getHistory().length).toBe(1);
  });
});

describe("PIPELINE-1 A: persistenceError separation", () => {
  it("records execution failure without a persistenceError", async () => {
    const engine = new PipelineEngine();
    const result = await engine.run(
      "persist-fail-exec",
      { name: "Execution fail" },
      failingExecutor,
    );
    expect(result.state.status).toBe("failed");
    expect(result.state.persistenceError).toBeUndefined();
  });

  it("records a terminal save failure as a persistenceError via lastAttempted capture", async () => {
    const store = new TerminalRejectingPipelineStore();
    const engine = new PipelineEngine({ store });
    const pipelineId = await engine.startAsync(
      "persist-fail-project",
      { name: "Terminal save fail" },
      mockExecutor,
    );
    // Wait a bit for async operations to complete
    await new Promise((resolve) => setTimeout(resolve, 100));
    // The terminal save is rejected on purpose.
    // The engine's catch handler attempts to save with persistenceError set,
    // and the store captures the state before rejecting.
    console.log("lastAttempted after wait:", store.lastAttempted);
    console.log("engineState after wait:", engine.getState(pipelineId));
    expect(store.lastAttempted?.pipelineId).toBe(pipelineId);
    expect(store.lastAttempted?.status).toBe("completed");
    expect(store.lastAttempted?.persistenceError).toContain(
      "Injected terminal save rejection",
    );
    // The persisted store still shows "running" (last successful save)
    expect(engine.getState(pipelineId)?.status).toBe("running");
  });
});

class TerminalRejectingPipelineStore extends InMemoryPipelineStore {
  lastAttempted: PipelineState | null = null;
  override async save(state: PipelineState): Promise<void> {
    if (state.status === "completed" || state.status === "cancelled") {
      this.lastAttempted = state;
      throw new Error("Injected terminal save rejection");
    }
    return super.save(state);
  }
}

describe("PIPELINE-1 A: run() persistence error (full pipeline)", () => {
  it("run() records persistenceError when final save fails after completion", async () => {
    // This test verifies the `run()` method's persistence error handling.
    // When the run completes successfully but the final durable save fails,
    // the state should record persistenceError and remain "completed".
    const store = new TerminalRejectingPipelineStoreForRun();
    const engine = new PipelineEngine({ store });

    const result = await engine.run(
      "persist-fail-run-project",
      { name: "Test" },
      mockExecutor,
    );

    // The result should show the pipeline completed
    expect(result.state.status).toBe("completed");
    // And a persistence error should be recorded
    expect(result.state.persistenceError).toContain(
      "Injected terminal save rejection",
    );
    // The last attempted state should capture this
    expect(store.lastAttempted?.status).toBe("completed");
    expect(store.lastAttempted?.persistenceError).toContain(
      "Injected terminal save rejection",
    );
  });

  it("run() does not record persistenceError when execution fails", async () => {
    const store = new TerminalRejectingPipelineStore();
    const engine = new PipelineEngine({ store });

    const result = await engine.run(
      "persist-fail-exec-project",
      { name: "Fail" },
      failingExecutor,
    );

    // The pipeline should fail without a persistence error
    expect(result.state.status).toBe("failed");
    expect(result.state.persistenceError).toBeUndefined();
  });
});

class TerminalRejectingPipelineStoreForRun extends InMemoryPipelineStore {
  lastAttempted: PipelineState | null = null;
  override async save(state: PipelineState): Promise<void> {
    // Reject on completed/cancelled status to test persistence errors
    if (state.status === "completed" || state.status === "cancelled") {
      this.lastAttempted = structuredClone(state);
      throw new Error("Injected terminal save rejection");
    }
    return super.save(state);
  }
}

describe("PIPELINE-1 A: startAsync() with persistence error", () => {
  it("records a terminal save failure as a persistenceError via captured state", async () => {
    // This test verifies that when the final save fails in startAsync(),
    // the persistenceError is recorded in state and captured via the store.
    const store = new CapturingRejectingPipelineStore();
    const engine = new PipelineEngine({ store });
    const pipelineId = await engine.startAsync(
      "persist-fail-project",
      { name: "Terminal save fail" },
      mockExecutor,
    );
    // The terminal save is rejected on purpose after capturing state.
    // The engine's catch handler attempts to save with persistenceError set,
    // and the store captures the state before rejecting.
    await vi.waitFor(() => {
      expect(store.capturedState?.pipelineId).toBe(pipelineId);
    });
    expect(store.capturedState?.status).toBe("completed");
    expect(store.capturedState?.persistenceError).toContain(
      "Injected terminal save rejection",
    );
    // The persisted store still shows "running" (last successful save before terminal)
    expect(engine.getState(pipelineId)?.status).toBe("running");
  });
});

class CapturingRejectingPipelineStore extends InMemoryPipelineStore {
  capturedState: PipelineState | null = null;
  override async save(state: PipelineState): Promise<void> {
    // Allow intermediate saves (pending, running, etc.)
    if (state.status === "pending" || state.status === "running") {
      return super.save(state);
    }
    // Terminal state (completed/cancelled): capture and reject
    this.capturedState = structuredClone(state);
    throw new Error("Injected terminal save rejection");
  }
}
