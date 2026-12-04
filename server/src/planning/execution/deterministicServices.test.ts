import { describe, expect, it } from "vitest";
import {
  runDeterministicService,
  SERVICE_EXPORT,
  SERVICE_GAME_DNA,
  SERVICE_SECURITY_REVIEW,
  SERVICE_VALIDATION,
  SERVICE_WORLD_MODEL,
} from "./deterministicServices";
import {
  DETERMINISTIC_SERVICE_IDS,
  GAME_GENERATION_PIPELINE,
  validatePipelineDefinition,
} from "../core/pipelineDefinition";
import { PlannerEngine } from "../core/PlannerEngine";
import { PlanExecutor } from "./PlanExecutor";

const SERVICE_NODE_IDS = [
  SERVICE_WORLD_MODEL,
  SERVICE_GAME_DNA,
  SERVICE_SECURITY_REVIEW,
  SERVICE_VALIDATION,
  SERVICE_EXPORT,
];

describe("STAGE 3A-3 deterministic services", () => {
  it("runs each declared service id and nothing else", () => {
    for (const id of SERVICE_NODE_IDS) {
      const output = runDeterministicService(id, {});
      expect(output._failed).toBeUndefined();
    }
    expect([...DETERMINISTIC_SERVICE_IDS].sort()).toEqual(
      [...SERVICE_NODE_IDS].sort(),
    );
  });

  it("fails closed for an unknown service id", () => {
    const output = runDeterministicService("not_a_service", {});
    expect(output._failed).toBe(true);
    expect(typeof output._error).toBe("string");
  });

  it("labels EXPORT as an honest passthrough, not a performed export", () => {
    const output = runDeterministicService(SERVICE_EXPORT, {});
    expect(output._passthrough).toBe(true);
    expect(output.exportPerformed).toBe(false);
  });

  it("security review over empty output examines nothing and says so", () => {
    const output = runDeterministicService(SERVICE_SECURITY_REVIEW, {});
    expect(output._failed).toBeUndefined();
    expect(output.reviewedScriptCount).toBe(0);
  });
});

describe("STAGE 3A-3 canonical DAG", () => {
  it("is version 2 with five service nodes and the eight agent nodes", () => {
    expect(GAME_GENERATION_PIPELINE.version).toBe(2);
    const services = GAME_GENERATION_PIPELINE.nodes.filter(
      (node) => node.kind === "service",
    );
    expect(services.map((node) => node.agent).sort()).toEqual(
      [...SERVICE_NODE_IDS].sort(),
    );
    expect(
      GAME_GENERATION_PIPELINE.nodes.filter((node) => node.kind !== "service"),
    ).toHaveLength(8);
  });

  it("validates cleanly, with no agent-contract check on service nodes", () => {
    expect(validatePipelineDefinition(GAME_GENERATION_PIPELINE)).toEqual([]);
  });

  it("rejects a service node whose id has no runner", () => {
    const issues = validatePipelineDefinition({
      id: "probe",
      version: 1,
      nodes: [{ kind: "service", agent: "made_up", type: "x", deps: [] }],
    });
    expect(issues.map((issue) => issue.code)).toEqual(["undefined-agent"]);
  });

  it("carries the service kind into planned task nodes", () => {
    const plan = new PlannerEngine().createPlan({
      intent: "generate",
      constraints: [],
    });
    const kinds = plan.graph
      .getAllNodes()
      .filter((node) => node.kind === "service")
      .map((node) => node.agent)
      .sort();
    expect(kinds).toEqual([...SERVICE_NODE_IDS].sort());
  });

  it("fails service nodes closed when no service executor is supplied", async () => {
    const plan = new PlannerEngine().createPlan({
      intent: "generate",
      constraints: [],
    });
    const result = await new PlanExecutor().executePlan(
      plan.planId,
      plan.graph,
      () => Promise.resolve({ ok: true }),
      { stopOnFailure: false },
    );
    expect(result.success).toBe(false);
    expect(result.failedNodes).toBeGreaterThan(0);
    const done = result.graph
      .getAllNodes()
      .filter((node) => node.status === "done")
      .map((node) => node.agent);
    for (const id of SERVICE_NODE_IDS) {
      expect(done).not.toContain(id);
    }
  });
});
