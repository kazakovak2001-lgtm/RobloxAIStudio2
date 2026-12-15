import { describe, expect, it } from "vitest";
import {
  PRODUCT_PLAN_REQUIRES_APPROVAL,
  PRODUCT_PLAN_STAGES,
  buildProductPlanDraft,
} from "../productPlan";

describe("buildProductPlanDraft", () => {
  it("pins the literal schema version", () => {
    const draft = buildProductPlanDraft({ name: "Crystal Collector" });
    expect(draft.schemaVersion).toBe("product-plan.v1");
  });

  it("runs stages in the orchestrator order and ends with export", () => {
    const draft = buildProductPlanDraft({ name: "Crystal Collector" });
    expect(draft.stageOrder).toEqual([
      "requirements",
      "creative_direction",
      "game_design",
      "specialized_design",
      "architecture",
      "code_generation",
      "validation",
      "playtesting",
      "review",
      "documentation",
      "export",
    ]);
    expect(draft.stageOrder[draft.stageOrder.length - 1]).toBe("export");
  });

  it("requires approval for export and only for export", () => {
    const draft = buildProductPlanDraft({ name: "X" });
    expect(draft.approvalRequiredFor).toBe("export");
    expect(PRODUCT_PLAN_REQUIRES_APPROVAL).toBe("export");
    const exportStages = PRODUCT_PLAN_STAGES.filter((s) => s.key === "export");
    expect(exportStages).toHaveLength(1);
  });

  it("marks sections needs_input and asks questions when fields are missing", () => {
    const draft = buildProductPlanDraft({ name: "Crystal Collector" });
    const audience = draft.sections.find((s) => s.key === "audience");
    expect(audience?.status).toBe("needs_input");
    expect(audience?.missingFields).toEqual(["targetAudience"]);
    expect(draft.openQuestions).toContain("Pro koho je hra určena?");
  });

  it("marks a section draft when all of its inputs are present", () => {
    const draft = buildProductPlanDraft({
      name: "Crystal Collector",
      genre: "adventure",
      description: "Sbírej krystaly a vyhýbej se monstrům.",
      targetAudience: "Děti 10–14 let",
      coreLoop: "sbírat, vylepšit, sbírat",
      mechanics: ["sběr", "vylepšení"],
      environment: "jeskyně",
    });
    expect(draft.sections.every((s) => s.status === "draft")).toBe(true);
    expect(draft.openQuestions).toEqual([]);
  });

  it("treats whitespace-only and empty arrays as missing", () => {
    const draft = buildProductPlanDraft({
      name: "X",
      genre: "   ",
      description: "ok",
      mechanics: [],
    });
    const concept = draft.sections.find((s) => s.key === "concept");
    expect(concept?.missingFields).toEqual(["genre"]);
    const mechanics = draft.sections.find((s) => s.key === "mechanics");
    expect(mechanics?.missingFields).toEqual(["mechanics"]);
  });

  it("is deterministic for identical input", () => {
    const concept = { name: "Crystal Collector", genre: "adventure" };
    expect(buildProductPlanDraft(concept)).toEqual(
      buildProductPlanDraft(concept),
    );
  });
});
