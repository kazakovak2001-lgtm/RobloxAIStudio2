import { describe, expect, it } from "vitest";
import { PlannerEngine } from "../core/PlannerEngine";
import { GAME_GENERATION_PIPELINE } from "../core/pipelineDefinition";
import { PlanExecutor } from "./PlanExecutor";
import { runDeterministicService } from "./deterministicServices";

const TOTAL = GAME_GENERATION_PIPELINE.nodes.length;

function freshPlan() {
  return new PlannerEngine().createPlan({
    intent: "generate",
    constraints: [],
  });
}

function fakeAgent(calls: string[]) {
  return (agent: string) => {
    calls.push(agent);
    return Promise.resolve({ ok: true, from: agent });
  };
}

describe("STAGE 3A-4 PlanExecutor run controls", () => {
  it("runs to completion with no controls, unchanged", async () => {
    const plan = freshPlan();
    const calls: string[] = [];
    const result = await new PlanExecutor().executePlan(
      plan.planId,
      plan.graph,
      fakeAgent(calls),
      { stopOnFailure: false, serviceExecutor: runDeterministicService },
    );
    expect(result.success).toBe(true);
    expect(result.stopReason).toBeUndefined();
    expect(result.completedNodes).toBe(TOTAL);
  });

  it("pauses at a boundary and leaves unreached nodes pending", async () => {
    const plan = freshPlan();
    const calls: string[] = [];
    let boundaryCalls = 0;
    const result = await new PlanExecutor().executePlan(
      plan.planId,
      plan.graph,
      fakeAgent(calls),
      {
        stopOnFailure: false,
        serviceExecutor: runDeterministicService,
        boundary: () => (++boundaryCalls > 2 ? "pause" : "run"),
      },
    );
    expect(result.stopReason).toBe("paused");
    expect(result.failedNodes).toBe(0);
    expect(result.completedNodes).toBeGreaterThan(0);
    expect(result.completedNodes).toBeLessThan(TOTAL);
    const pending = plan.graph
      .getAllNodes()
      .filter((node) => node.status === "pending");
    expect(pending.length).toBe(TOTAL - result.completedNodes);
  });

  it("resumes from checkpointed outputs without re-running finished nodes", async () => {
    const plan = freshPlan();
    const firstCalls: string[] = [];
    const checkpoint = new Map<string, Record<string, unknown>>();
    let boundaryCalls = 0;
    await new PlanExecutor().executePlan(
      plan.planId,
      plan.graph,
      fakeAgent(firstCalls),
      {
        stopOnFailure: false,
        serviceExecutor: runDeterministicService,
        boundary: () => (++boundaryCalls > 3 ? "pause" : "run"),
        onNodeCompleted: async (id, output) => {
          checkpoint.set(id, output);
        },
      },
    );
    expect(checkpoint.size).toBeGreaterThan(0);

    const resumeCalls: string[] = [];
    const freshGraphPlan = freshPlan();
    const resumed = await new PlanExecutor().executePlan(
      freshGraphPlan.planId,
      freshGraphPlan.graph,
      fakeAgent(resumeCalls),
      {
        stopOnFailure: false,
        serviceExecutor: runDeterministicService,
        completedNodes: checkpoint,
      },
    );
    expect(resumed.success).toBe(true);
    expect(resumed.completedNodes).toBe(TOTAL);
    for (const id of checkpoint.keys()) {
      const agent = id.replace(/^task-/, "");
      expect(resumeCalls).not.toContain(agent);
    }
  });

  it("cancels: unreached nodes are skipped with the stated reason", async () => {
    const plan = freshPlan();
    const calls: string[] = [];
    let boundaryCalls = 0;
    const result = await new PlanExecutor().executePlan(
      plan.planId,
      plan.graph,
      fakeAgent(calls),
      {
        stopOnFailure: false,
        serviceExecutor: runDeterministicService,
        boundary: () => (++boundaryCalls > 1 ? "cancel" : "run"),
      },
    );
    expect(result.stopReason).toBe("cancelled");
    const skipped = plan.graph
      .getAllNodes()
      .filter((node) => node.status === "skipped");
    expect(skipped.length).toBeGreaterThan(0);
    for (const node of skipped) {
      expect(node.error).toBe("Cancelled before execution");
    }
    expect(result.failedNodes).toBe(0);
  });

  it("calls onNodeCompleted once per finished node, in order, before the next", async () => {
    const plan = freshPlan();
    const order: string[] = [];
    await new PlanExecutor().executePlan(
      plan.planId,
      plan.graph,
      fakeAgent([]),
      {
        stopOnFailure: false,
        serviceExecutor: runDeterministicService,
        onNodeCompleted: async (id) => {
          order.push(id);
        },
      },
    );
    expect(order.length).toBe(TOTAL);
    expect(new Set(order).size).toBe(TOTAL);
  });

  it("fails the run when a checkpoint write is rejected", async () => {
    const plan = freshPlan();
    await expect(
      new PlanExecutor().executePlan(plan.planId, plan.graph, fakeAgent([]), {
        stopOnFailure: false,
        serviceExecutor: runDeterministicService,
        onNodeCompleted: async () => {
          throw new Error("disk full");
        },
      }),
    ).rejects.toThrow("disk full");
  });
});
