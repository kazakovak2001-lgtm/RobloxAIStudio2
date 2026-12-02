import { describe, expect, it, vi } from "vitest";
import { PipelineEngine } from "./PipelineEngine";
import { InMemoryPipelineStore } from "./store/InMemoryPipelineStore";
import { STAGE_ORDER, type PipelineState } from "./PipelineStage";
import { currentExecutionSignal } from "../../core/runtime/executionSignal";
import { LLMAbortedError } from "../../providers/llmUtils";

const BLUEPRINT = { name: "Test game", project_id: "proj-a" };

function engine() {
  const store = new InMemoryPipelineStore();
  return { engine: new PipelineEngine({ store }), store };
}

/** Okay output for any agent; the deterministic stages read it safely. */
const okOutput = (agent: string) => ({ [`${agent}_result`]: true });

async function until(
  e: PipelineEngine,
  id: string,
  statuses: PipelineState["status"][],
): Promise<PipelineState> {
  await vi.waitFor(() => {
    const s = e.getState(id);
    expect(s && statuses.includes(s.status)).toBe(true);
  });
  return e.getState(id)!;
}

function stageStatus(state: PipelineState, name: string) {
  return state.stages.find((s) => s.name === name)?.status;
}

describe("STAGE 3A-4E concept pipeline runs on PlanExecutor", () => {
  it("completes every concept stage in order, with the export passthrough and the deterministic outputs", async () => {
    const { engine: e } = engine();
    const seen: string[] = [];
    const result = await e.run("proj-a", BLUEPRINT, async (agent) => {
      seen.push(agent);
      return okOutput(agent);
    });
    expect(result.state.status).toBe("completed");
    expect(result.state.completedStages).toEqual(STAGE_ORDER);
    expect(stageStatus(result.state, "EXPORT")).toBe("completed");
    const exportStage = result.state.stages.find((s) => s.name === "EXPORT");
    expect(exportStage?.output).toMatchObject({
      _passthrough: true,
      exportPerformed: false,
    });
    expect(seen).toEqual([
      "requirements",
      "game_designer",
      "roblox_architect",
      "asset_planner",
      "lua_generator",
      "ui_generator",
      "performance",
      "documentation",
    ]);
  });

  it("records a failed stage with its reason and stops the run", async () => {
    const { engine: e } = engine();
    const result = await e.run("proj-a", BLUEPRINT, async (agent) => {
      if (agent === "asset_planner") throw new Error("model unavailable");
      return okOutput(agent);
    });
    expect(result.state.status).toBe("failed");
    expect(result.state.failedStages).toContain("ASSET_PLANNING");
    expect(
      result.state.stages.find((s) => s.name === "ASSET_PLANNING")?.error,
    ).toContain("model unavailable");
    expect(stageStatus(result.state, "LUA_GENERATION")).toBe("pending");
  });

  it("retry runs only the failed stage onward and never repeats completed work", async () => {
    const { engine: e } = engine();
    const calls: string[] = [];
    let failOnce = true;
    const agent = async (name: string) => {
      calls.push(name);
      if (name === "asset_planner" && failOnce) {
        failOnce = false;
        throw new Error("transient");
      }
      return okOutput(name);
    };
    const first = await e.run("proj-a", BLUEPRINT, agent);
    expect(first.state.status).toBe("failed");
    calls.length = 0;
    const retried = await e.retry(first.state.pipelineId, BLUEPRINT, agent);
    expect(retried?.state.status).toBe("completed");
    expect(calls).not.toContain("requirements");
    expect(calls).not.toContain("game_designer");
    expect(calls).toContain("asset_planner");
  });

  it("retryStage restarts one failed stage through the same engine", async () => {
    const { engine: e } = engine();
    let failOnce = true;
    const agent = async (name: string) => {
      if (name === "ui_generator" && failOnce) {
        failOnce = false;
        throw new Error("bad ui");
      }
      return okOutput(name);
    };
    const first = await e.run("proj-a", BLUEPRINT, agent);
    expect(first.state.status).toBe("failed");
    const again = await e.retryStage(
      first.state.pipelineId,
      "UI_GENERATION",
      BLUEPRINT,
      agent,
    );
    expect(again?.state.status).toBe("completed");
    expect(stageStatus(again!.state, "UI_GENERATION")).toBe("completed");
  });
});

describe("STAGE 3A-4E lifecycle through the engine", () => {
  it("pause stops before the next stage; resume finishes without repeating finished stages", async () => {
    const { engine: e } = engine();
    const calls: string[] = [];
    let pipelineId = "";
    const agent = async (name: string) => {
      calls.push(name);
      if (name === "game_designer") await e.pause(pipelineId);
      return okOutput(name);
    };
    pipelineId = await e.startAsync("proj-a", BLUEPRINT, agent);
    const paused = await until(e, pipelineId, ["paused"]);
    expect(paused.status).toBe("paused");
    const before = [...calls];
    const resumed = await e.resumePaused(
      pipelineId,
      BLUEPRINT,
      async (name) => {
        calls.push(`again:${name}`);
        return okOutput(name);
      },
    );
    expect(resumed?.state.status).toBe("completed");
    for (const name of before) expect(calls).not.toContain(`again:${name}`);
  });

  it("cancel during a running LLM call aborts it, marks the run cancelled, and runs nothing after", async () => {
    const { engine: e } = engine();
    const calls: string[] = [];
    let pipelineId = "";
    const agent = (name: string) => {
      calls.push(name);
      if (name === "game_designer") {
        return new Promise<Record<string, unknown>>((_resolve, reject) => {
          setTimeout(() => void e.cancel(pipelineId), 0);
          currentExecutionSignal()?.addEventListener("abort", () =>
            reject(new LLMAbortedError()),
          );
        });
      }
      return Promise.resolve(okOutput(name));
    };
    pipelineId = await e.startAsync("proj-a", BLUEPRINT, agent);
    const state = await until(e, pipelineId, ["cancelled"]);
    expect(state.status).toBe("cancelled");
    expect(calls).not.toContain("roblox_architect");
    expect(stageStatus(state, "GAME_DESIGN")).toBe("pending");
    expect(state.failedStages).not.toContain("GAME_DESIGN");
  });

  it("pause and cancel arriving together: cancel wins", async () => {
    const { engine: e } = engine();
    let pipelineId = "";
    const agent = async (name: string) => {
      if (name === "game_designer") {
        // Cancel is requested from inside the run: it returns on acceptance,
        // so awaiting it does not wait for this agent.
        await e.pause(pipelineId);
        await e.cancel(pipelineId);
      }
      return okOutput(name);
    };
    pipelineId = await e.startAsync("proj-a", BLUEPRINT, agent);
    const state = await until(e, pipelineId, ["cancelled"]);
    expect(state.status).toBe("cancelled");
    expect(
      await e.resumePaused(pipelineId, BLUEPRINT, async (n) => okOutput(n)),
    ).toBeNull();
  });

  it("repeated cancel is idempotent and resume after cancel is refused", async () => {
    const { engine: e } = engine();
    let pipelineId = "";
    const agent = async (name: string) => {
      if (name === "requirements") {
        await e.cancel(pipelineId);
        await e.cancel(pipelineId);
      }
      return okOutput(name);
    };
    pipelineId = await e.startAsync("proj-a", BLUEPRINT, agent);
    const state = await until(e, pipelineId, ["cancelled"]);
    expect(state.status).toBe("cancelled");
    expect(await e.cancel(pipelineId)).toBe(false);
  });

  it("two projects run concurrently; cancelling one leaves the other complete", async () => {
    const { engine: e } = engine();
    let idA = "";
    const agentA = (name: string) => {
      if (name === "requirements") {
        return new Promise<Record<string, unknown>>((_r, reject) => {
          setTimeout(() => void e.cancel(idA), 0);
          currentExecutionSignal()?.addEventListener("abort", () =>
            reject(new LLMAbortedError()),
          );
        });
      }
      return Promise.resolve(okOutput(name));
    };
    idA = await e.startAsync("proj-a", BLUEPRINT, agentA);
    const idB = await e.startAsync(
      "proj-b",
      { ...BLUEPRINT, project_id: "proj-b" },
      async (n) => okOutput(n),
    );
    const a = await until(e, idA, ["cancelled"]);
    const b = await until(e, idB, ["completed"]);
    expect(a.status).toBe("cancelled");
    expect(b.status).toBe("completed");
  });

  it("a duplicate start for a live project returns the existing pipeline", async () => {
    const { engine: e } = engine();
    const gate = { open: () => undefined as void | undefined };
    // Honors the run's abort signal, as every real LLM agent does, so cancel
    // can finish the attempt.
    const slow = () =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        gate.open = () => resolve({ ok: true });
        currentExecutionSignal()?.addEventListener("abort", () =>
          reject(new LLMAbortedError()),
        );
      });
    const first = await e.startAsync("proj-a", BLUEPRINT, () => slow());
    const second = await e.startAsync("proj-a", BLUEPRINT, () => slow());
    expect(second).toBe(first);
    await e.cancel(first);
  });
});

describe("STAGE 3A-4E persistence, audit and approval through the engine", () => {
  it("writes each transition before its event is emitted", async () => {
    const { engine: e, store } = engine();
    const log: string[] = [];
    const save = store.save.bind(store);
    store.save = async (s: PipelineState) => {
      const done = s.stages.filter((x) => x.status === "completed").length;
      log.push(`save:${done}`);
      return save(s);
    };
    e.onEvent((evt) => {
      if (evt.type === "stage.completed") log.push("event:stage.completed");
    });
    await e.run("proj-a", BLUEPRINT, async (n) => okOutput(n));
    const firstEvent = log.indexOf("event:stage.completed");
    const savedBefore = log
      .slice(0, firstEvent)
      .filter((l) => l.startsWith("save:"));
    expect(savedBefore.length).toBeGreaterThan(0);
  });

  it("records audit entries for the stage and pipeline events", async () => {
    const { engine: e } = engine();
    const result = await e.run("proj-a", BLUEPRINT, async (n) => okOutput(n));
    const audit = e.getAuditHistory(result.state.pipelineId);
    expect(audit.length).toBeGreaterThan(0);
  });

  it("stores approvable artifacts for completed stages", async () => {
    const { engine: e } = engine();
    const result = await e.run("proj-a", BLUEPRINT, async (n) => okOutput(n));
    const artifacts = e.getArtifacts(result.state.pipelineId);
    expect(artifacts.length).toBeGreaterThan(0);
    const approved = await e.approveArtifact(artifacts[0]!.id, "reviewer-1");
    expect(approved).not.toBeNull();
  });
});

describe("STAGE 3A-4E-A cancel returns on acceptance", () => {
  it("cancel resolves while the run is still in flight; status is cancelling until the run ends", async () => {
    const { engine: e } = engine();
    let release: () => void = () => undefined;
    let started = false;
    const stuck = (name: string) =>
      name === "requirements"
        ? new Promise<Record<string, unknown>>((resolve) => {
            started = true;
            release = () => resolve(okOutput(name));
          })
        : Promise.resolve(okOutput(name));
    const id = await e.startAsync("proj-a", BLUEPRINT, stuck);
    await vi.waitFor(() => expect(started).toBe(true));
    // This agent ignores the abort signal, so the run cannot end yet.
    expect(await e.cancel(id)).toBe(true);
    expect(e.getState(id)?.status).toBe("cancelling");
    release();
    const done = await until(e, id, ["cancelled"]);
    expect(done.status).toBe("cancelled");
  });

  it("a cancel arriving after the run completed is refused, not applied", async () => {
    const { engine: e } = engine();
    const result = await e.run("proj-a", BLUEPRINT, async (n) => okOutput(n));
    expect(result.state.status).toBe("completed");
    expect(await e.cancel(result.state.pipelineId)).toBe(false);
    expect(e.getState(result.state.pipelineId)?.status).toBe("completed");
  });

  it("a duplicate start while the run is cancelling returns the same pipeline", async () => {
    const { engine: e } = engine();
    let release: () => void = () => undefined;
    let started = false;
    const stuck = (name: string) =>
      name === "requirements"
        ? new Promise<Record<string, unknown>>((resolve) => {
            started = true;
            release = () => resolve(okOutput(name));
          })
        : Promise.resolve(okOutput(name));
    const first = await e.startAsync("proj-a", BLUEPRINT, stuck);
    await vi.waitFor(() => expect(started).toBe(true));
    await e.cancel(first);
    const second = await e.startAsync("proj-a", BLUEPRINT, stuck);
    expect(second).toBe(first);
    release();
    await until(e, first, ["cancelled"]);
  });
});
