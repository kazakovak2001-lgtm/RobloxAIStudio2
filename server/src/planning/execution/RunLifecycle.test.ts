import { describe, expect, it } from "vitest";
import { PlannerEngine } from "../core/PlannerEngine";
import { GAME_GENERATION_PIPELINE } from "../core/pipelineDefinition";
import { PlanExecutor } from "./PlanExecutor";
import { RunLifecycle } from "./RunLifecycle";
import { runDeterministicService } from "./deterministicServices";

const TOTAL = GAME_GENERATION_PIPELINE.nodes.length;

describe("STAGE 3A-4B RunLifecycle transitions", () => {
  it("pause then resume returns to running", () => {
    const l = new RunLifecycle();
    expect(l.request("pause")).toMatchObject({
      accepted: true,
      changed: true,
      state: "paused",
    });
    expect(l.request("resume")).toMatchObject({
      accepted: true,
      changed: true,
      state: "running",
    });
  });

  it("repeated pause and repeated resume are idempotent", () => {
    const l = new RunLifecycle();
    l.request("pause");
    expect(l.request("pause")).toMatchObject({
      accepted: true,
      changed: false,
      state: "paused",
    });
    l.request("resume");
    expect(l.request("resume")).toMatchObject({
      accepted: true,
      changed: false,
      state: "running",
    });
  });

  it("cancel from running and from paused both end cancelled", () => {
    const a = new RunLifecycle();
    expect(a.request("cancel")).toMatchObject({
      accepted: true,
      changed: true,
      state: "cancelled",
    });
    const b = new RunLifecycle();
    b.request("pause");
    expect(b.request("cancel")).toMatchObject({
      accepted: true,
      changed: true,
      state: "cancelled",
    });
  });

  it("repeated cancel is idempotent", () => {
    const l = new RunLifecycle();
    l.request("cancel");
    expect(l.request("cancel")).toMatchObject({
      accepted: true,
      changed: false,
      state: "cancelled",
    });
  });

  it("pause after cancel is refused", () => {
    const l = new RunLifecycle();
    l.request("cancel");
    const out = l.request("pause");
    expect(out.accepted).toBe(false);
    expect(l.current()).toBe("cancelled");
  });

  it("resume after cancel is refused and the run never resumes", () => {
    const l = new RunLifecycle();
    l.request("pause");
    l.request("cancel");
    expect(l.request("resume").accepted).toBe(false);
    expect(l.current()).toBe("cancelled");
    expect(l.boundary()).toBe("cancel");
  });

  it("cancel wins over pause at the boundary", () => {
    const l = new RunLifecycle();
    l.request("pause");
    l.request("cancel");
    expect(l.boundary()).toBe("cancel");
  });

  it("a finished run refuses every request", () => {
    const l = new RunLifecycle();
    l.finish();
    expect(l.request("pause").accepted).toBe(false);
    expect(l.request("resume").accepted).toBe(false);
    expect(l.request("cancel").accepted).toBe(false);
  });

  it("cancel aborts the signal exactly once", () => {
    const l = new RunLifecycle();
    expect(l.signal.aborted).toBe(false);
    l.request("cancel");
    expect(l.signal.aborted).toBe(true);
  });

  it("finish after cancel keeps cancelled", () => {
    const l = new RunLifecycle();
    l.request("cancel");
    l.finish();
    expect(l.current()).toBe("cancelled");
  });

  it("every ordered pair of requests from running leaves a legal state", () => {
    const kinds = ["pause", "resume", "cancel"] as const;
    for (const first of kinds) {
      for (const second of kinds) {
        const l = new RunLifecycle();
        l.request(first);
        l.request(second);
        if (first === "cancel" || second === "cancel") {
          expect(l.current()).toBe("cancelled");
        } else {
          expect(["running", "paused"]).toContain(l.current());
        }
      }
    }
  });
});

describe("STAGE 3A-4B lifecycle applied to a running plan", () => {
  it("cancel requested during a running node stops before the next node", async () => {
    const plan = new PlannerEngine().createPlan({
      intent: "g",
      constraints: [],
    });
    const lifecycle = new RunLifecycle();
    const calls: string[] = [];
    const result = await new PlanExecutor().executePlan(
      plan.planId,
      plan.graph,
      (agent) => {
        calls.push(agent);
        if (calls.length === 1) lifecycle.request("cancel");
        return Promise.resolve({ ok: true });
      },
      {
        stopOnFailure: false,
        serviceExecutor: runDeterministicService,
        boundary: () => lifecycle.boundary(),
        signal: lifecycle.signal,
      },
    );
    expect(result.stopReason).toBe("cancelled");
    expect(calls.length).toBe(1);
    expect(result.completedNodes).toBeLessThan(TOTAL);
    expect(lifecycle.current()).toBe("cancelled");
  });

  it("pause then resume during a run completes every node once", async () => {
    const plan = new PlannerEngine().createPlan({
      intent: "g",
      constraints: [],
    });
    const lifecycle = new RunLifecycle();
    const calls: string[] = [];
    let n = 0;
    const result = await new PlanExecutor().executePlan(
      plan.planId,
      plan.graph,
      (agent) => {
        calls.push(agent);
        n += 1;
        if (n === 2) lifecycle.request("pause");
        return Promise.resolve({ ok: true });
      },
      {
        stopOnFailure: false,
        serviceExecutor: runDeterministicService,
        boundary: () => lifecycle.boundary(),
      },
    );
    expect(result.stopReason).toBe("paused");
    lifecycle.request("resume");
    const resumeCalls: string[] = [];
    const completed = new Map<string, Record<string, unknown>>();
    for (const node of plan.graph.getAllNodes()) {
      if (node.status === "done" && node.output)
        completed.set(node.id, node.output);
    }
    const finish = await new PlanExecutor().executePlan(
      plan.planId,
      plan.graph,
      (agent) => {
        resumeCalls.push(agent);
        return Promise.resolve({ ok: true });
      },
      {
        stopOnFailure: false,
        serviceExecutor: runDeterministicService,
        boundary: () => lifecycle.boundary(),
      },
    );
    expect(finish.completedNodes).toBe(TOTAL);
    for (const agent of calls) expect(resumeCalls).not.toContain(agent);
  });

  it("an already-aborted signal stops the run before any node", async () => {
    const plan = new PlannerEngine().createPlan({
      intent: "g",
      constraints: [],
    });
    const controller = new AbortController();
    controller.abort();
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
        signal: controller.signal,
      },
    );
    expect(result.stopReason).toBe("cancelled");
    expect(calls.length).toBe(0);
  });
});
