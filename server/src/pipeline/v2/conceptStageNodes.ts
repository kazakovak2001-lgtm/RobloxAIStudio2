/**
 * conceptStageNodes.ts
 *
 * Stage 3A-4E. The explicit mapping from the concept pipeline's stage names
 * (the names the concept API exposes) to what runs them on PlanExecutor.
 *
 * Every stage has an entry. The concept pipeline runs its stages strictly in
 * STAGE_ORDER, each seeing everything before it, so the concept run is a
 * linear chain built from this table. It is not the canonical DAG: the
 * canonical DAG is unchanged, and it has no planner or orchestrator stage
 * here.
 *
 * - `input`: REQUEST is the request itself. It completes first, with the
 *   passthrough output the v2 executor always recorded for it.
 * - `agent`: an agent registered in AgentRegistry. OPTIMIZATION runs the
 *   performance capability and DOCUMENTATION runs the documentation
 *   capability. Both existed in the concept pipeline before and still run as
 *   chain stages, not as new DAG nodes or new roles.
 * - `service`: a deterministic service, run by runDeterministicService.
 */

import type { StageName } from "./PipelineStage";

export type ConceptStageMapping =
  | { readonly kind: "input" }
  | { readonly kind: "agent"; readonly agent: string }
  | { readonly kind: "service"; readonly service: string };

export const CONCEPT_STAGE_NODES: Readonly<
  Record<StageName, ConceptStageMapping>
> = {
  REQUEST: { kind: "input" },
  REQUIREMENTS: { kind: "agent", agent: "requirements" },
  GAME_DESIGN: { kind: "agent", agent: "game_designer" },
  ARCHITECTURE: { kind: "agent", agent: "roblox_architect" },
  ASSET_PLANNING: { kind: "agent", agent: "asset_planner" },
  LUA_GENERATION: { kind: "agent", agent: "lua_generator" },
  UI_GENERATION: { kind: "agent", agent: "ui_generator" },
  WORLD_MODEL: { kind: "service", service: "world_model" },
  GAME_DNA: { kind: "service", service: "game_dna" },
  VALIDATION: { kind: "service", service: "validation" },
  SECURITY_REVIEW: { kind: "service", service: "security_review" },
  OPTIMIZATION: { kind: "agent", agent: "performance" },
  DOCUMENTATION: { kind: "agent", agent: "documentation" },
  EXPORT: { kind: "service", service: "export" },
};
