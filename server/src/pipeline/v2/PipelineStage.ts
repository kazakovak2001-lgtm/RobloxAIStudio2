/**
 * Pipeline stage definitions and state types.
 */

import { randomUUID } from "crypto";

export type StageName =
  | "REQUEST"
  | "REQUIREMENTS"
  | "GAME_DESIGN"
  | "ARCHITECTURE"
  | "ASSET_PLANNING"
  | "LUA_GENERATION"
  | "UI_GENERATION"
  | "WORLD_MODEL"
  | "GAME_DNA"
  | "VALIDATION"
  | "SECURITY_REVIEW"
  | "OPTIMIZATION"
  | "DOCUMENTATION"
  | "EXPORT";
export type PipelineStatus =
  | "pending"
  | "running"
  | "completed"
  | "failed"
  | "recovering"
  | "paused"
  | "cancelling"
  | "cancelled";
export type StageStatus =
  "pending" | "running" | "completed" | "failed" | "skipped";

export const STAGE_ORDER: StageName[] = [
  "REQUEST",
  "REQUIREMENTS",
  "GAME_DESIGN",
  "ARCHITECTURE",
  "ASSET_PLANNING",
  "LUA_GENERATION",
  "UI_GENERATION",
  "WORLD_MODEL",
  "GAME_DNA",
  "VALIDATION",
  "SECURITY_REVIEW",
  "OPTIMIZATION",
  "DOCUMENTATION",
  "EXPORT",
];

export const STAGE_AGENT_MAP: Record<StageName, string | null> = {
  REQUEST: null,
  REQUIREMENTS: "requirements",
  GAME_DESIGN: "game_designer",
  ARCHITECTURE: "roblox_architect",
  ASSET_PLANNING: "asset_planner",
  LUA_GENERATION: "lua_generator",
  UI_GENERATION: "ui_generator",
  // Derived from claims earlier stages already made, not produced by an
  // agent of its own. See WORLD-1A.
  WORLD_MODEL: null,
  // Derived from the world model by a pure function. See NOVELTY-1.
  GAME_DNA: null,
  // Deterministic service, not an agent. `tester` produces a plan of tests
  // whose status is `pending`; recorded as `validationReport.json` it reads as
  // a validation result, which is not what it is. See PIPELINE-1B.
  VALIDATION: null,
  // Deterministic service, not an agent: the questions it answers are
  // structural, so a model would add cost and variance without adding truth.
  SECURITY_REVIEW: null,
  OPTIMIZATION: "performance",
  DOCUMENTATION: "documentation",
  EXPORT: null,
};

export interface StageRecord {
  name: StageName;
  status: StageStatus;
  agentId: string | null;
  startedAt?: number;
  completedAt?: number;
  durationMs?: number;
  output?: Record<string, unknown>;
  error?: string;
}

export interface PipelineState {
  pipelineId: string;
  projectId: string;
  currentStage: StageName | null;
  completedStages: StageName[];
  failedStages: StageName[];
  stages: StageRecord[];
  status: PipelineStatus;
  startedAt: number;
  finishedAt?: number;
  /**
   * The execution-generation counter. Each recovery restart increments it so
   * the durable claim ID `${pipelineId}:${recoveryCount}` is unique across
   * restarts, mirroring the AutonomousSession pattern.
   */
  recoveryCount: number;
  /**
   * Set when the run completed but its final durable save failed. The
   * execution itself succeeded; only the persistence record could not be
   * written. Status stays "completed" — the work did not fail.
   */
  persistenceError?: string;
}

export function createPipelineState(projectId: string): PipelineState {
  return {
    pipelineId: `pipeline-${randomUUID().slice(0, 10)}`,
    projectId,
    currentStage: null,
    completedStages: [],
    failedStages: [],
    stages: STAGE_ORDER.map((name) => ({
      name,
      status: "pending",
      agentId: STAGE_AGENT_MAP[name],
    })),
    status: "pending",
    startedAt: Date.now(),
    recoveryCount: 0,
  };
}
