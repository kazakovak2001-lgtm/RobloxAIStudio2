/**
 * deterministicServices.ts
 *
 * Stage 3A-3. The deterministic stages of the generation pipeline, as pure
 * functions over the accumulated output of earlier nodes.
 *
 * Both execution paths use these functions:
 *  - the canonical DAG (`GAME_GENERATION_PIPELINE`), where each service is a
 *    `kind: "service"` node run through `PlanExecutor`'s service executor;
 *  - the former v2 stage loop, which held the same logic inline before the
 *    legacy executor was removed.
 *
 * Nothing here calls a model. Each function derives its result from what
 * earlier nodes produced, and reports `_failed` instead of throwing so a
 * `PlanExecutor` run fails the node closed.
 */

import { reviewLuaSecurity } from "../../validation/luaSecurityReview";
import { buildGenerationValidationReport } from "../../validation/generationValidation";
import {
  getPlayableLuaIssues,
  normalizeLuaScripts,
  type PlayableLuaScript,
} from "../../types/playableLua";
import { buildGameDna, buildGameDnaReport } from "../../validation/gameDna";
import { buildWorldModel, type WorldModel } from "../../validation/worldModel";
import { crossValidateWorld } from "../../validation/worldCrossValidation";

/** Service ids this module runs. Must match `DETERMINISTIC_SERVICE_IDS`. */
export const SERVICE_WORLD_MODEL = "world_model";
export const SERVICE_GAME_DNA = "game_dna";
export const SERVICE_SECURITY_REVIEW = "security_review";
export const SERVICE_VALIDATION = "validation";
export const SERVICE_EXPORT = "export";

/** The world model claimed by the design and architecture outputs. */
export function worldModelFrom(
  accumulated: Record<string, unknown>,
): WorldModel {
  return buildWorldModel({
    gameDesign: accumulated,
    architecture: accumulated,
  });
}

/**
 * Security review over whatever Lua is present.
 *
 * Unreviewable output yields a report over zero scripts rather than an error:
 * the review is advisory, so it must never fail a pipeline, and
 * `reviewedScriptCount: 0` states plainly that nothing was examined.
 */
export function securityReviewFrom(
  accumulated: Record<string, unknown>,
): Record<string, unknown> {
  try {
    return { ...reviewLuaSecurity(normalizeLuaScripts(accumulated)) };
  } catch {
    return { ...reviewLuaSecurity([]) };
  }
}

/** Game DNA. No prior generations are compared, so the report says so. */
export function gameDnaFrom(
  accumulated: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...buildGameDnaReport({
      dna: buildGameDna(worldModelFrom(accumulated)),
      priorsFound: 0,
      priors: [],
    }),
  };
}

/**
 * Validation report for generated output.
 *
 * `luaPresent` is supplied by the caller: the v2 executor reads it from its
 * saved stage state, the DAG reads it from the accumulated outputs.
 */
export function validationReportFrom(input: {
  readonly accumulated: Record<string, unknown>;
  readonly luaStageOutput?: Record<string, unknown>;
  readonly luaPresent: boolean;
}): Record<string, unknown> {
  const sources = [input.accumulated, input.luaStageOutput];

  let luaIssues: readonly string[] = [];
  let normalized = false;
  let scripts: readonly PlayableLuaScript[] = [];
  for (const source of sources) {
    if (source === undefined) continue;
    try {
      scripts = normalizeLuaScripts(source);
      luaIssues = getPlayableLuaIssues(scripts);
      normalized = true;
      break;
    } catch (error) {
      // Keep the first reason. Output the contract cannot even read as
      // scripts is a different failure from output it read and rejected,
      // and reporting it as "no Lua" would erase that distinction.
      if (luaIssues.length === 0) {
        luaIssues = [
          error instanceof Error
            ? error.message
            : "Lua generation output could not be read",
        ];
      }
    }
  }

  return {
    ...buildGenerationValidationReport({
      luaPresent: input.luaPresent,
      luaIssues: normalized || input.luaPresent ? luaIssues : [],
      // This path never builds a UI instance tree, so claiming any outcome
      // for it would be an invention.
      ui: { status: "not-attempted" },
      // WORLD-1A. The comparison runs here too, so the world model is checked.
      world:
        scripts.length > 0
          ? crossValidateWorld(worldModelFrom(input.accumulated), scripts)
          : undefined,
    }),
  };
}

/** Whether the accumulated outputs contain readable, non-empty Lua. */
export function luaPresentIn(accumulated: Record<string, unknown>): boolean {
  try {
    return normalizeLuaScripts(accumulated).length > 0;
  } catch {
    return false;
  }
}

/**
 * EXPORT. Honest passthrough: no export is performed and nothing is written
 * to Studio. The output states that, so it cannot read as a finished export.
 */
export function exportPassthroughFrom(): Record<string, unknown> {
  return {
    _stage: "EXPORT",
    _passthrough: true,
    exportPerformed: false,
  };
}

/**
 * Run one deterministic service by id over the accumulated outputs.
 *
 * An unknown id fails closed with `_failed`, so a service node can never
 * succeed without a runner.
 */
export function runDeterministicService(
  serviceId: string,
  accumulated: Record<string, unknown>,
): Record<string, unknown> {
  switch (serviceId) {
    case SERVICE_WORLD_MODEL:
      return { ...worldModelFrom(accumulated) };
    case SERVICE_GAME_DNA:
      return gameDnaFrom(accumulated);
    case SERVICE_SECURITY_REVIEW:
      return securityReviewFrom(accumulated);
    case SERVICE_VALIDATION:
      return validationReportFrom({
        accumulated,
        luaPresent: luaPresentIn(accumulated),
      });
    case SERVICE_EXPORT:
      return exportPassthroughFrom();
    default:
      return {
        _failed: true,
        _error: `no deterministic runner for service "${serviceId}"`,
      };
  }
}
