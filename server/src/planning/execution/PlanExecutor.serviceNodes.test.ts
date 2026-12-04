import { describe, expect, it } from "vitest";
import { TaskGraph } from "../model/TaskGraph";
import { PlanExecutor } from "./PlanExecutor";

// Stage 3A. A deterministic service is a DAG node without an agent. It runs
// once through serviceExecutor and its output feeds its dependents.
function graphWithService(): TaskGraph {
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
    id: "world_model",
    kind: "service",
    agent: "world_model",
    type: "derivation",
    input: {},
    dependencies: ["requirements"],
    status: "pending",
    priority: 2,
  });
  graph.addNode({
    id: "lua",
    agent: "lua_generator",
    type: "generation",
    input: {},
    dependencies: ["world_model"],
    status: "pending",
    priority: 3,
  });
  return graph;
}

describe("PlanExecutor service nodes (stage 3A)", () => {
  it("runs a service node through serviceExecutor and never through an agent", async () => {
    const agentCalls: string[] = [];
    const serviceCalls: string[] = [];
    const result = await new PlanExecutor().executePlan(
      "exec-service-route",
      graphWithService(),
      async (agentType) => {
        agentCalls.push(agentType);
        return { ok: agentType };
      },
      {
        serviceExecutor: async (serviceId) => {
          serviceCalls.push(serviceId);
          return { derived: true };
        },
      },
    );

    expect(serviceCalls).toEqual(["world_model"]);
    expect(agentCalls).toEqual(["requirements", "lua_generator"]);
    expect(result.success).toBe(true);
  });

  it("feeds the service output to the dependent agent", async () => {
    let luaInput: Record<string, unknown> | undefined;
    await new PlanExecutor().executePlan(
      "exec-service-input",
      graphWithService(),
      async (agentType, input) => {
        if (agentType === "lua_generator") luaInput = input;
        return { ok: agentType };
      },
      { serviceExecutor: async () => ({ worldClaim: "from service" }) },
    );

    expect(JSON.stringify(luaInput)).toContain("from service");
  });

  it("fails the service node closed when no service executor is given", async () => {
    const agentCalls: string[] = [];
    const graph = graphWithService();
    const result = await new PlanExecutor().executePlan(
      "exec-service-missing",
      graph,
      async (agentType) => {
        agentCalls.push(agentType);
        return { ok: agentType };
      },
      { stopOnFailure: true },
    );

    expect(result.success).toBe(false);
    expect(graph.getNode("world_model")?.status).toBe("failed");
    expect(graph.getNode("world_model")?.error).toMatch(/no service executor/);
    expect(agentCalls).toEqual(["requirements"]);
  });

  it("records a failed service as a failed node with its reason", async () => {
    const graph = graphWithService();
    const result = await new PlanExecutor().executePlan(
      "exec-service-failed",
      graph,
      async (agentType) => ({ ok: agentType }),
      {
        stopOnFailure: true,
        serviceExecutor: async () => ({ _failed: true, _error: "bad model" }),
      },
    );

    expect(result.success).toBe(false);
    expect(graph.getNode("world_model")).toMatchObject({
      status: "failed",
      error: "bad model",
    });
  });

  it("does not call the service executor for a service node restored as completed", async () => {
    const serviceCalls: string[] = [];
    await new PlanExecutor().executePlan(
      "exec-service-resume",
      graphWithService(),
      async (agentType) => ({ ok: agentType }),
      {
        completedNodes: new Map([
          ["requirements", { brief: "a" }],
          ["world_model", { derived: true }],
        ]),
        serviceExecutor: async (serviceId) => {
          serviceCalls.push(serviceId);
          return { derived: true };
        },
      },
    );

    expect(serviceCalls).toEqual([]);
  });
});
