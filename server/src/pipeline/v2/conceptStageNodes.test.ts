import { describe, expect, it } from "vitest";
import { STAGE_ORDER } from "./PipelineStage";
import { CONCEPT_STAGE_NODES } from "./conceptStageNodes";
import { DETERMINISTIC_SERVICE_IDS } from "../../planning/core/pipelineDefinition";
import { getAgentDefinition } from "../../agents/contract/agentContract";

describe("STAGE 3A-4E concept stage mapping", () => {
  it("has an explicit entry for every concept stage, in order", () => {
    expect(Object.keys(CONCEPT_STAGE_NODES).sort()).toEqual(
      [...STAGE_ORDER].sort(),
    );
  });

  it("maps every agent stage to a defined agent and every service to a runner", () => {
    for (const stage of STAGE_ORDER) {
      const m = CONCEPT_STAGE_NODES[stage];
      if (m.kind === "agent") expect(getAgentDefinition(m.agent)).toBeDefined();
      if (m.kind === "service")
        expect(DETERMINISTIC_SERVICE_IDS).toContain(m.service);
    }
  });

  it("keeps REQUEST as input and runs OPTIMIZATION and DOCUMENTATION as agent stages", () => {
    expect(CONCEPT_STAGE_NODES.REQUEST).toEqual({ kind: "input" });
    expect(CONCEPT_STAGE_NODES.OPTIMIZATION).toEqual({
      kind: "agent",
      agent: "performance",
    });
    expect(CONCEPT_STAGE_NODES.DOCUMENTATION).toEqual({
      kind: "agent",
      agent: "documentation",
    });
  });

  it("maps the five deterministic stages to services", () => {
    for (const stage of [
      "WORLD_MODEL",
      "GAME_DNA",
      "VALIDATION",
      "SECURITY_REVIEW",
      "EXPORT",
    ] as const) {
      expect(CONCEPT_STAGE_NODES[stage].kind).toBe("service");
    }
  });
});
