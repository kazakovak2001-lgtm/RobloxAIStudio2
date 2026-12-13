/**
 * CustomAgentTypes.ts
 *
 * Typy pro ukládání a správu uživatelských vlastních agentů.
 * Custom agenty umožňují Pro/Studio plány vytvořit vlastní agenty
 * s vlastními rolemi, prompt templáty a pozicemi v pipeline.
 */

import type { AgentCapability } from "../../agents/contract/agentContract";

/**
 * Umístění custom agenta v pipeline generování.
 * Pozice určují, kde se agent spustí v timeline generování.
 */
export type PipelinePosition =
  | "requirement"
  | "planning"
  | "design"
  | "architecture"
  | "generation"
  | "synthesis";

/**
 * Uložená definice uživatelského custom agenta.
 */
export interface CustomAgentDefinition {
  id: string;
  name: string;
  role: string;
  promptTemplate?: string;
  pipelinePosition?: PipelinePosition;
  capabilities: AgentCapability[];
  createdAt: string;
  updatedAt: string;
  createdBy: string;
}

/**
 * Vstup pro vytvoření nového custom agenta.
 */
export interface CreateCustomAgentInput {
  name: string;
  role: string;
  promptTemplate?: string;
  pipelinePosition?: PipelinePosition;
  capabilities: AgentCapability[];
}

/**
 * Aktualizace existujícího custom agenta.
 */
export interface UpdateCustomAgentInput {
  name?: string;
  role?: string;
  promptTemplate?: string;
  pipelinePosition?: PipelinePosition;
  capabilities?: AgentCapability[];
}

/**
 * Mapování pipeline pozice na agent id.
 * Umožňuje agentům nahradit standardní pipeline agenty.
 */
export interface PipelineOverride {
  position: PipelinePosition;
  agentId: string;
}

/**
 * Metadata o custom agentovi pro frontend.
 */
export interface CustomAgentMetadata {
  id: string;
  name: string;
  role: string;
  pipelinePosition?: PipelinePosition;
  capabilities: AgentCapability[];
  isBuiltIn: boolean;
}
