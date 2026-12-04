import { afterEach, describe, expect, it, vi } from "vitest";
import { PlannerEngine } from "../core/PlannerEngine";
import { GAME_GENERATION_PIPELINE } from "../core/pipelineDefinition";
import { PlanExecutor } from "./PlanExecutor";
import { RunRegistry } from "./RunRegistry";
import { runDeterministicService } from "./deterministicServices";
import { currentExecutionSignal } from "../../core/runtime/executionSignal";
import { OllamaProvider } from "../../providers/ollama";
import { LLMAbortedError } from "../../providers/llmUtils";

const TOTAL = GAME_GENERATION_PIPELINE.nodes.length;

afterEach(() => {
  vi.unstubAllGlobals();
});

function freshPlan() {
  return new PlannerEngine().createPlan({ intent: "g", constraints: [] });
}

/** Mock fetch that never answers and rejects with AbortError on abort. */
function hangingFetch() {
  return vi.fn((_url: string, init?: RequestInit) => {
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        const err = new Error("The operation was aborted.");
        err.name = "AbortError";
        reject(err);
      });
    });
  });
}

describe("STAGE 3A-4D RunRegistry bookkeeping", () => {
  it("creates, gets and requests a run in its project", () => {
    const reg = new RunRegistry();
    const lifecycle = reg.create("p1", "r1");
    expect(lifecycle).not.toBeNull();
    expect(reg.get("p1", "r1")).toBe(lifecycle);
    expect(reg.request("p1", "r1", "pause")).toMatchObject({
      accepted: true,
      changed: true,
      state: "paused",
    });
  });

  it("refuses a duplicate start of a live run in the same project", () => {
    const reg = new RunRegistry();
    expect(reg.create("p1", "r1")).not.toBeNull();
    expect(reg.create("p1", "r1")).toBeNull();
  });

  it("isolates tenants: a run id alone or a foreign project never resolves", () => {
    const reg = new RunRegistry();
    const a = reg.create("projectA", "same");
    const b = reg.create("projectB", "same");
    expect(a).not.toBe(b);
    expect(reg.get("projectC", "same")).toBeNull();
    expect(reg.request("projectC", "same", "cancel").accepted).toBe(false);
    expect(a?.current()).toBe("running");
    expect(b?.current()).toBe("running");
  });

  it("cancelling one project's run leaves the other project's run untouched", () => {
    const reg = new RunRegistry();
    const a = reg.create("projectA", "same");
    const b = reg.create("projectB", "same");
    reg.request("projectA", "same", "cancel");
    expect(a?.current()).toBe("cancelled");
    expect(b?.current()).toBe("running");
    expect(b?.signal.aborted).toBe(false);
  });

  it("cleans up on release: the run is gone and a later request is refused", () => {
    const reg = new RunRegistry();
    reg.create("p1", "r1");
    expect(reg.size()).toBe(1);
    expect(reg.release("p1", "r1")).toBe(true);
    expect(reg.size()).toBe(0);
    expect(reg.release("p1", "r1")).toBe(false);
    expect(reg.request("p1", "r1", "cancel").accepted).toBe(false);
  });

  it("repeated cancel through the registry is idempotent", () => {
    const reg = new RunRegistry();
    reg.create("p1", "r1");
    reg.request("p1", "r1", "cancel");
    expect(reg.request("p1", "r1", "cancel")).toMatchObject({
      accepted: true,
      changed: false,
      state: "cancelled",
    });
  });

  it("pause and resume through the registry still behave; cancel beats pause", () => {
    const reg = new RunRegistry();
    reg.create("p1", "r1");
    reg.request("p1", "r1", "pause");
    expect(reg.get("p1", "r1")?.boundary()).toBe("pause");
    reg.request("p1", "r1", "resume");
    expect(reg.get("p1", "r1")?.boundary()).toBe("run");
    reg.request("p1", "r1", "pause");
    reg.request("p1", "r1", "cancel");
    expect(reg.get("p1", "r1")?.boundary()).toBe("cancel");
    expect(reg.request("p1", "r1", "resume").accepted).toBe(false);
  });
});

describe("STAGE 3A-4D registry cancels a real plan run", () => {
  it("cancel before any node starts runs no agent", async () => {
    const reg = new RunRegistry();
    const lifecycle = reg.create("p1", "run-a");
    reg.request("p1", "run-a", "cancel");
    const plan = freshPlan();
    const calls: string[] = [];
    const result = await new PlanExecutor().executePlan(
      plan.planId,
      plan.graph,
      (agent) => {
        calls.push(agent);
        return Promise.resolve({ ok: true });
      },
      {
        stopOnFailure: false,
        serviceExecutor: runDeterministicService,
        boundary: () => lifecycle!.boundary(),
        signal: lifecycle!.signal,
      },
    );
    expect(result.stopReason).toBe("cancelled");
    expect(calls.length).toBe(0);
    expect(result.success).toBe(false);
  });

  it("two concurrent runs: cancelling A stops only A; B completes every node", async () => {
    const reg = new RunRegistry();
    const la = reg.create("p1", "run-a")!;
    const lb = reg.create("p1", "run-b")!;
    const planA = freshPlan();
    const planB = freshPlan();
    const callsA: string[] = [];
    const callsB: string[] = [];
    const runA = new PlanExecutor().executePlan(
      planA.planId,
      planA.graph,
      (agent) => {
        callsA.push(agent);
        if (callsA.length === 1) {
          return new Promise((_res, rej) => {
            setTimeout(() => reg.request("p1", "run-a", "cancel"), 0);
            currentExecutionSignal()?.addEventListener("abort", () =>
              rej(new LLMAbortedError()),
            );
          });
        }
        return Promise.resolve({ ok: true });
      },
      {
        stopOnFailure: false,
        serviceExecutor: runDeterministicService,
        boundary: () => la.boundary(),
        signal: la.signal,
      },
    );
    const runB = new PlanExecutor().executePlan(
      planB.planId,
      planB.graph,
      (agent) => {
        callsB.push(agent);
        return Promise.resolve({ ok: true });
      },
      {
        stopOnFailure: false,
        serviceExecutor: runDeterministicService,
        boundary: () => lb.boundary(),
        signal: lb.signal,
      },
    );
    const [resA, resB] = await Promise.all([runA, runB]);
    expect(resA.stopReason).toBe("cancelled");
    expect(callsA.length).toBe(1);
    expect(resA.success).toBe(false);
    expect(resB.success).toBe(true);
    expect(resB.completedNodes).toBe(TOTAL);
    expect(lb.signal.aborted).toBe(false);
  });

  it("cancel during an in-flight Ollama fetch aborts it once, with no retry and no next node", async () => {
    const fetchMock = hangingFetch();
    vi.stubGlobal("fetch", fetchMock);
    const provider = new OllamaProvider({
      baseURL: "http://mock.invalid",
      timeout: 60000,
      maxRetries: 3,
    });
    const reg = new RunRegistry();
    const lifecycle = reg.create("p1", "run-ollama")!;
    const plan = freshPlan();
    const calls: string[] = [];
    const pending = new PlanExecutor()
      .executePlan(
        plan.planId,
        plan.graph,
        (agent) => {
          calls.push(agent);
          return provider
            .generate("p", { signal: currentExecutionSignal() })
            .then((text) => ({ text }));
        },
        {
          stopOnFailure: false,
          serviceExecutor: runDeterministicService,
          boundary: () => lifecycle.boundary(),
          signal: lifecycle.signal,
        },
      )
      .catch((err: unknown) => ({ thrown: err }));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    reg.request("p1", "run-ollama", "cancel");
    const result = await pending;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(calls.length).toBe(1);
    expect(lifecycle.signal.aborted).toBe(true);
    expect(result.stopReason).toBe("cancelled");
    expect(result.success).toBe(false);
    const node = plan.graph.getAllNodes().find((n) => n.agent === calls[0]);
    expect(node?.status).not.toBe("done");
  });

  it("a cancelled run is not reported as success", async () => {
    const reg = new RunRegistry();
    const lifecycle = reg.create("p1", "run-x")!;
    const plan = freshPlan();
    const result = await new PlanExecutor().executePlan(
      plan.planId,
      plan.graph,
      () => {
        reg.request("p1", "run-x", "cancel");
        return Promise.resolve({ ok: true });
      },
      {
        stopOnFailure: false,
        serviceExecutor: runDeterministicService,
        boundary: () => lifecycle.boundary(),
        signal: lifecycle.signal,
      },
    );
    expect(result.success).toBe(false);
    expect(result.stopReason).toBe("cancelled");
  });
});
