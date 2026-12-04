import { describe, expect, it } from "vitest";
import { TaskGraph } from "../model/TaskGraph";
import { PlanExecutor } from "./PlanExecutor";

// Stage 3A. A resumed plan must not call an agent again for a node that
// already completed, and must still feed that node's output to its dependents.
function chainGraph(): TaskGraph {
  const graph = new TaskGraph("generate playable game");
  graph.addNode({
    id: "requirements",
    agent: "requirements",
    type: "analysis",
    input: {},
    dependencies: [],
    status: "pending",
    priority: 1,
  });
  graph.addNode({
    id: "planner",
    agent: "planner",
    type: "planning",
    input: {},
    dependencies: ["requirements"],
    status: "pending",
    priority: 2,
  });
  return graph;
}

describe("PlanExecutor completedNodes (stage 3A)", () => {
  it("skips the agent for a completed node and runs only the rest", async () => {
    const calls: string[] = [];
    const result = await new PlanExecutor().executePlan(
      "exec-resume-skip",
      chainGraph(),
      async (agentType) => {
        calls.push(agentType);
        return { ok: agentType };
      },
      {
        completedNodes: new Map([
          ["requirements", { brief: "from earlier run" }],
        ]),
      },
    );

    expect(calls).toEqual(["planner"]);
    expect(result.success).toBe(true);
  });

  it("passes the restored output to the dependent node", async () => {
    let plannerInput: Record<string, unknown> | undefined;
    await new PlanExecutor().executePlan(
      "exec-resume-input",
      chainGraph(),
      async (agentType, input) => {
        if (agentType === "planner") plannerInput = input;
        return { ok: agentType };
      },
      {
        completedNodes: new Map([
          ["requirements", { brief: "from earlier run" }],
        ]),
      },
    );

    expect(JSON.stringify(plannerInput)).toContain("from earlier run");
  });

  it("calls no agent at all when every node is already complete", async () => {
    const calls: string[] = [];
    const graph = chainGraph();
    const result = await new PlanExecutor().executePlan(
      "exec-resume-all",
      graph,
      async (agentType) => {
        calls.push(agentType);
        return { ok: agentType };
      },
      {
        completedNodes: new Map([
          ["requirements", { brief: "a" }],
          ["planner", { plan: "b" }],
        ]),
      },
    );

    expect(calls).toEqual([]);
    expect(result.success).toBe(true);
    expect(graph.getNode("planner")?.status).toBe("done");
  });

  it("is idempotent: resuming twice from the same record runs the agent once", async () => {
    const calls: string[] = [];
    const executor = new PlanExecutor();
    const completed = new Map([["requirements", { brief: "a" }]]);
    const agent = async (agentType: string) => {
      calls.push(agentType);
      return { ok: agentType };
    };

    await executor.executePlan("exec-idem-1", chainGraph(), agent, {
      completedNodes: completed,
    });
    await executor.executePlan("exec-idem-2", chainGraph(), agent, {
      completedNodes: completed,
    });

    expect(calls).toEqual(["planner", "planner"]);
  });

  it("refuses a completed node id that is not in the plan", async () => {
    await expect(
      new PlanExecutor().executePlan(
        "exec-resume-unknown",
        chainGraph(),
        async (agentType) => ({ ok: agentType }),
        { completedNodes: new Map([["not-in-plan", { x: 1 }]]) },
      ),
    ).rejects.toThrow(/not-in-plan/);
  });

  it("runs unchanged when completedNodes is omitted", async () => {
    const calls: string[] = [];
    await new PlanExecutor().executePlan(
      "exec-no-resume",
      chainGraph(),
      async (agentType) => {
        calls.push(agentType);
        return { ok: agentType };
      },
    );
    expect(calls).toEqual(["requirements", "planner"]);
  });
});
