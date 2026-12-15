/**
 * ProductPlan — structured product plan produced for a game concept.
 *
 * Deterministic core: the agent order, the section skeleton and the
 * missing-input detection. No LLM call happens here. The AI Co-pilot
 * elaboration layer fills the section content on top of this skeleton.
 *
 * Status: PARTIALLY IMPLEMENTED — model and builder only; not yet persisted,
 * not yet exposed through a route, and not yet rendered in the Frontend.
 */

export const PRODUCT_PLAN_SCHEMA_VERSION = "product-plan.v1" as const;

/** Orchestrated team stages, in the order the Orchestrator runs them. */
export const PRODUCT_PLAN_STAGES = [
  {
    key: "requirements",
    agents: ["requirements"],
    outputFile: "requirements.json",
  },
  {
    key: "creative_direction",
    agents: ["creative_director", "market_intelligence"],
    outputFile: "creative_design.json",
  },
  {
    key: "game_design",
    agents: ["game_designer"],
    outputFile: "game_design.json",
  },
  {
    key: "specialized_design",
    agents: ["level_designer", "narrative_designer", "economy_designer"],
    outputFile: "level_design.json",
  },
  {
    key: "architecture",
    agents: ["roblox_architect"],
    outputFile: "architecture.json",
  },
  {
    key: "code_generation",
    agents: ["lua_generator"],
    outputFile: "lua/",
  },
  {
    key: "validation",
    agents: ["validator", "security_engineer"],
    outputFile: "validation_report.json",
  },
  {
    key: "playtesting",
    agents: ["qa_tester"],
    outputFile: "test_report.json",
  },
  {
    key: "review",
    agents: ["performance_engineer", "ai_reviewer"],
    outputFile: "performance_report.json",
  },
  {
    key: "documentation",
    agents: ["documentation_writer"],
    outputFile: "documentation/",
  },
  {
    key: "export",
    agents: ["publisher"],
    outputFile: "export_build_report.json",
  },
] as const;

export type ProductPlanStageKey = (typeof PRODUCT_PLAN_STAGES)[number]["key"];

/** Export and publishing always require an explicit approval. */
export const PRODUCT_PLAN_REQUIRES_APPROVAL: ProductPlanStageKey = "export";

export type ProductPlanSectionStatus = "needs_input" | "draft";

export interface ProductPlanSection {
  readonly key: string;
  readonly stage: ProductPlanStageKey;
  readonly status: ProductPlanSectionStatus;
  readonly missingFields: readonly string[];
}

export interface GameConceptInput {
  readonly name: string;
  readonly genre?: string;
  readonly description?: string;
  readonly targetAudience?: string;
  readonly coreLoop?: string;
  readonly mechanics?: readonly string[];
  readonly environment?: string;
}

export interface ProductPlanDraft {
  readonly schemaVersion: typeof PRODUCT_PLAN_SCHEMA_VERSION;
  readonly gameName: string;
  readonly stageOrder: readonly ProductPlanStageKey[];
  readonly sections: readonly ProductPlanSection[];
  readonly openQuestions: readonly string[];
  readonly approvalRequiredFor: ProductPlanStageKey;
}

export interface ProductPlanSectionRule {
  readonly key: string;
  readonly stage: ProductPlanStageKey;
  readonly required: readonly (keyof GameConceptInput)[];
}

/** Canonical section set for product-plan.v1. Validation checks against it. */
export const PRODUCT_PLAN_SECTION_RULES: readonly ProductPlanSectionRule[] = [
  { key: "concept", stage: "requirements", required: ["genre", "description"] },
  {
    key: "audience",
    stage: "creative_direction",
    required: ["targetAudience"],
  },
  { key: "core_loop", stage: "game_design", required: ["coreLoop"] },
  { key: "mechanics", stage: "game_design", required: ["mechanics"] },
  {
    key: "environment",
    stage: "specialized_design",
    required: ["environment"],
  },
];

const QUESTIONS: Readonly<Record<keyof GameConceptInput, string>> = {
  name: "Jaký je název hry?",
  genre: "Jaký je žánr hry?",
  description: "Jak hru stručně popíšeš?",
  targetAudience: "Pro koho je hra určena?",
  coreLoop: "Jaká je hlavní herní smyčka (co hráč opakuje)?",
  mechanics: "Jaké herní mechaniky mají být ve hře?",
  environment: "Jak má vypadat prostředí a mapa?",
};

function isFilled(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (Array.isArray(value)) return value.some((v) => String(v).trim() !== "");
  return value !== undefined && value !== null;
}

/**
 * Build the plan skeleton from a concept. Pure and deterministic: the same
 * concept always yields the same skeleton, so the output is safe to hash.
 */
export function buildProductPlanDraft(
  concept: GameConceptInput,
): ProductPlanDraft {
  const sections: ProductPlanSection[] = PRODUCT_PLAN_SECTION_RULES.map(
    (rule) => {
      const missingFields = rule.required.filter(
        (field) => !isFilled(concept[field]),
      ) as string[];
      return {
        key: rule.key,
        stage: rule.stage,
        status: missingFields.length > 0 ? "needs_input" : "draft",
        missingFields,
      };
    },
  );

  const openQuestions = (Object.keys(QUESTIONS) as (keyof GameConceptInput)[])
    .filter((field) => {
      const rule = PRODUCT_PLAN_SECTION_RULES.find((r) =>
        r.required.includes(field),
      );
      return rule !== undefined && !isFilled(concept[field]);
    })
    .map((field) => QUESTIONS[field]);

  return {
    schemaVersion: PRODUCT_PLAN_SCHEMA_VERSION,
    gameName: concept.name.trim(),
    stageOrder: PRODUCT_PLAN_STAGES.map((s) => s.key),
    sections,
    openQuestions,
    approvalRequiredFor: PRODUCT_PLAN_REQUIRES_APPROVAL,
  };
}
