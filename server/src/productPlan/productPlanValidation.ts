/**
 * Strict validation for product-plan.v1. Input is untrusted: every field is
 * checked against the canonical stage and section sets before anything is
 * persisted. Unknown keys are rejected rather than silently dropped.
 */

import {
  PRODUCT_PLAN_REQUIRES_APPROVAL,
  PRODUCT_PLAN_SCHEMA_VERSION,
  PRODUCT_PLAN_SECTION_RULES,
  PRODUCT_PLAN_STAGES,
  type GameConceptInput,
  type ProductPlanDraft,
  type ProductPlanSection,
  type ProductPlanSectionStatus,
} from "./productPlan";

export type ProductPlanValidationResult<T> =
  { ok: true; value: T } | { ok: false; errors: string[] };

const MAX_NAME = 255;
const MAX_TEXT = 2000;
const MAX_LIST_ITEMS = 50;
const MAX_LIST_ITEM = 200;
const MAX_QUESTIONS = 50;
const MAX_QUESTION = 500;

const DOCUMENT_KEYS = [
  "schemaVersion",
  "gameName",
  "stageOrder",
  "sections",
  "openQuestions",
  "approvalRequiredFor",
] as const;

const CONCEPT_KEYS = [
  "name",
  "genre",
  "description",
  "targetAudience",
  "coreLoop",
  "mechanics",
  "environment",
] as const;

const SECTION_STATUSES: readonly ProductPlanSectionStatus[] = [
  "needs_input",
  "draft",
];

type Dict = Record<string, unknown>;

function isDict(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(object: Dict, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key);
}

function checkUnknownKeys(
  object: Dict,
  allowed: readonly string[],
  path: string,
  errors: string[],
): void {
  for (const key of Object.keys(object)) {
    if (!allowed.includes(key)) errors.push(`${path}.${key} is not allowed`);
  }
}

function readString(
  object: Dict,
  key: string,
  path: string,
  max: number,
  errors: string[],
  { required }: { required: boolean },
): string | undefined {
  if (!hasOwn(object, key) || object[key] === undefined) {
    if (required) errors.push(`${path}.${key} is required`);
    return undefined;
  }
  const value = object[key];
  if (typeof value !== "string") {
    errors.push(`${path}.${key} must be a string`);
    return undefined;
  }
  if (value.length > max) errors.push(`${path}.${key} exceeds ${max} chars`);
  return value;
}

function readStringList(
  value: unknown,
  path: string,
  maxItems: number,
  maxItem: number,
  errors: string[],
): string[] {
  if (!Array.isArray(value)) {
    errors.push(`${path} must be an array`);
    return [];
  }
  if (value.length > maxItems) errors.push(`${path} exceeds ${maxItems} items`);
  value.forEach((item, index) => {
    if (typeof item !== "string") {
      errors.push(`${path}[${index}] must be a string`);
    } else if (item.length > maxItem) {
      errors.push(`${path}[${index}] exceeds ${maxItem} chars`);
    }
  });
  return value.filter((item): item is string => typeof item === "string");
}

/** Validates the body of POST /product-plan: a concept, not a finished plan. */
export function validateGameConcept(
  input: unknown,
): ProductPlanValidationResult<GameConceptInput> {
  const errors: string[] = [];
  if (!isDict(input)) {
    return { ok: false, errors: ["concept must be an object"] };
  }
  checkUnknownKeys(input, CONCEPT_KEYS, "concept", errors);

  const name = readString(input, "name", "concept", MAX_NAME, errors, {
    required: true,
  });
  if (name !== undefined && name.trim().length === 0) {
    errors.push("concept.name must not be empty");
  }
  const genre = readString(input, "genre", "concept", MAX_TEXT, errors, {
    required: false,
  });
  const description = readString(
    input,
    "description",
    "concept",
    MAX_TEXT,
    errors,
    { required: false },
  );
  const targetAudience = readString(
    input,
    "targetAudience",
    "concept",
    MAX_TEXT,
    errors,
    { required: false },
  );
  const coreLoop = readString(input, "coreLoop", "concept", MAX_TEXT, errors, {
    required: false,
  });
  const environment = readString(
    input,
    "environment",
    "concept",
    MAX_TEXT,
    errors,
    { required: false },
  );
  const mechanics =
    input.mechanics === undefined
      ? undefined
      : readStringList(
          input.mechanics,
          "concept.mechanics",
          MAX_LIST_ITEMS,
          MAX_LIST_ITEM,
          errors,
        );

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      name: name as string,
      genre,
      description,
      targetAudience,
      coreLoop,
      environment,
      mechanics,
    },
  };
}

/**
 * Validates a complete product-plan.v1 document. The stage order and section
 * set are fixed by the code, so a document cannot add, drop or reorder them.
 */
export function validateProductPlanDocument(
  input: unknown,
): ProductPlanValidationResult<ProductPlanDraft> {
  const errors: string[] = [];
  if (!isDict(input)) {
    return { ok: false, errors: ["plan must be an object"] };
  }
  checkUnknownKeys(input, DOCUMENT_KEYS, "plan", errors);

  if (input.schemaVersion !== PRODUCT_PLAN_SCHEMA_VERSION) {
    errors.push(`plan.schemaVersion must be "${PRODUCT_PLAN_SCHEMA_VERSION}"`);
  }

  const gameName = readString(input, "gameName", "plan", MAX_NAME, errors, {
    required: true,
  });
  if (gameName !== undefined && gameName.trim().length === 0) {
    errors.push("plan.gameName must not be empty");
  }

  const canonicalStages = PRODUCT_PLAN_STAGES.map((s) => s.key) as string[];
  if (
    !Array.isArray(input.stageOrder) ||
    input.stageOrder.length !== canonicalStages.length ||
    input.stageOrder.some((stage, index) => stage !== canonicalStages[index])
  ) {
    errors.push("plan.stageOrder must match the canonical stage order");
  }

  if (input.approvalRequiredFor !== PRODUCT_PLAN_REQUIRES_APPROVAL) {
    errors.push(
      `plan.approvalRequiredFor must be "${PRODUCT_PLAN_REQUIRES_APPROVAL}"`,
    );
  }

  const openQuestions = readStringList(
    input.openQuestions,
    "plan.openQuestions",
    MAX_QUESTIONS,
    MAX_QUESTION,
    errors,
  );

  const sections = validateSections(input.sections, errors);

  if (errors.length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      schemaVersion: PRODUCT_PLAN_SCHEMA_VERSION,
      gameName: (gameName as string).trim(),
      stageOrder: [...canonicalStages] as ProductPlanDraft["stageOrder"],
      sections,
      openQuestions,
      approvalRequiredFor: PRODUCT_PLAN_REQUIRES_APPROVAL,
    },
  };
}

function validateSections(
  value: unknown,
  errors: string[],
): ProductPlanSection[] {
  if (!Array.isArray(value)) {
    errors.push("plan.sections must be an array");
    return [];
  }
  const expected = new Map(PRODUCT_PLAN_SECTION_RULES.map((r) => [r.key, r]));
  if (value.length !== expected.size) {
    errors.push(`plan.sections must contain exactly ${expected.size} sections`);
  }

  const seen = new Set<string>();
  const result: ProductPlanSection[] = [];
  value.forEach((raw, index) => {
    const path = `plan.sections[${index}]`;
    if (!isDict(raw)) {
      errors.push(`${path} must be an object`);
      return;
    }
    checkUnknownKeys(
      raw,
      ["key", "stage", "status", "missingFields"],
      path,
      errors,
    );

    const key = raw.key;
    const rule = typeof key === "string" ? expected.get(key) : undefined;
    if (typeof key !== "string" || !rule) {
      errors.push(`${path}.key is not a known section`);
      return;
    }
    if (seen.has(key)) errors.push(`${path}.key "${key}" is duplicated`);
    seen.add(key);

    if (raw.stage !== rule.stage) {
      errors.push(`${path}.stage must be "${rule.stage}"`);
    }
    if (!SECTION_STATUSES.includes(raw.status as ProductPlanSectionStatus)) {
      errors.push(`${path}.status is not a known status`);
    }
    const allowedMissing = rule.required as readonly string[];
    const missing = readStringList(
      raw.missingFields,
      `${path}.missingFields`,
      allowedMissing.length,
      MAX_LIST_ITEM,
      errors,
    );
    for (const field of missing) {
      if (!allowedMissing.includes(field)) {
        errors.push(`${path}.missingFields has unknown field "${field}"`);
      }
    }
    const expectedStatus = missing.length > 0 ? "needs_input" : "draft";
    if (raw.status !== expectedStatus) {
      errors.push(
        `${path}.status must be "${expectedStatus}" for these missingFields`,
      );
    }

    result.push({
      key,
      stage: rule.stage,
      status: expectedStatus,
      missingFields: missing,
    });
  });

  return result;
}
