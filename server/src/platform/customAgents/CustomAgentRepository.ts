/**
 * CustomAgentRepository — Storage-backed custom agent management with tier limits.
 *
 * Ownership. A custom agent belongs to the user that created it, and every
 * read and write here names that user. The durable key is the composite
 * `${userId}:${agentId}`, never the bare agent id, so two users can never
 * overwrite or even address each other's records, and a lookup that does not
 * know its owner does not exist. A mismatch answers `null` or `false`, the same
 * as a missing record, so existence of another user's agent is not revealed.
 *
 * Agent content (name, role, prompt template) is user supplied and therefore
 * data, never instructions for the platform.
 */

import { randomBytes } from "node:crypto";
import { AGENT_CAPABILITIES } from "../../agents/contract/agentContract";
import type {
  CustomAgentDefinition,
  CreateCustomAgentInput,
  UpdateCustomAgentInput,
  PipelinePosition,
} from "./CustomAgentTypes";
import type { User } from "../users/UserTypes";
import { TIER_LIMITS } from "../users/UserTypes";
import {
  InMemoryStorageProvider,
  type DurableMutation,
  type StorageProvider,
} from "../storage/StorageProvider";

export const CUSTOM_AGENT_LIMITS = {
  nameMax: 80,
  roleMax: 80,
  promptTemplateMax: 8000,
  capabilitiesMax: AGENT_CAPABILITIES.length,
} as const;

const PIPELINE_POSITIONS: readonly PipelinePosition[] = [
  "requirement",
  "planning",
  "design",
  "architecture",
  "generation",
  "synthesis",
];

export class CustomAgentValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CustomAgentValidationError";
  }
}

export class CustomAgentLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CustomAgentLimitError";
  }
}

export interface PreparedCustomAgentCreate {
  agent: CustomAgentDefinition;
  mutation: DurableMutation;
}

export interface CustomAgentRepositoryOptions {
  storage?: StorageProvider;
}

export class CustomAgentRepository {
  private readonly collection = "custom_agents";

  constructor(
    private readonly storage: StorageProvider = new InMemoryStorageProvider(),
  ) {}

  /**
   * Create an agent. The tier limit is enforced here so a caller cannot forget
   * it. The check and the write are two steps, so two concurrent creations by
   * one user can both pass at `limit - 1`; the limit is a product guard, not a
   * security boundary, and the overshoot is bounded by the number of racing
   * requests.
   */
  async createDurable(
    userId: string,
    input: CreateCustomAgentInput,
    user?: User,
  ): Promise<CustomAgentDefinition> {
    const verdict = this.checkTierLimits(userId, user);
    if (!verdict.allowed) {
      throw new CustomAgentLimitError(verdict.reason ?? "Limit reached");
    }
    const prepared = this.prepareCreate(userId, input);
    await this.storage.applyDurableBatch([prepared.mutation]);
    return prepared.agent;
  }

  /**
   * Validates before anything is built, so a rejected input persists nothing.
   * Does not check the tier limit: a caller batching this with other writes owns
   * that decision.
   */
  prepareCreate(
    userId: string,
    input: CreateCustomAgentInput,
  ): PreparedCustomAgentCreate {
    this.assertUserId(userId);
    const agent = this.buildDefinition(userId, this.validateCreate(input));
    return {
      agent,
      mutation: {
        operation: "set",
        collection: this.collection,
        id: this.key(userId, agent.id),
        data: agent,
        requireAbsent: true,
      },
    };
  }

  /** The agent `id` owned by `userId`, or null. Another user's agent is null. */
  getById(userId: string, id: string): CustomAgentDefinition | null {
    if (!this.isUsableId(userId) || !this.isUsableId(id)) return null;
    const agent = this.storage.get<CustomAgentDefinition>(
      this.collection,
      this.key(userId, id),
    );
    // The key already names the owner; compare the record as well so a record
    // written under the wrong key is still not served.
    return agent && agent.createdBy === userId ? agent : null;
  }

  getByUser(userId: string): CustomAgentDefinition[] {
    if (!this.isUsableId(userId)) return [];
    return this.storage
      .list<CustomAgentDefinition>(this.collection)
      .filter((agent) => agent.createdBy === userId);
  }

  countByUser(userId: string): number {
    return this.getByUser(userId).length;
  }

  /**
   * Update fields of an owned agent. The write is a compare-and-set against the
   * record that was read, so two concurrent updates cannot silently overwrite
   * each other: the loser fails instead of losing a change. Returns null when
   * the agent is missing or not the caller's.
   */
  async updateDurable(
    userId: string,
    id: string,
    updates: UpdateCustomAgentInput,
  ): Promise<CustomAgentDefinition | null> {
    const existing = this.getById(userId, id);
    if (!existing) return null;

    const checked = this.validateUpdate(updates);
    const updated: CustomAgentDefinition = {
      ...existing,
      ...(checked.name !== undefined ? { name: checked.name } : {}),
      ...(checked.role !== undefined ? { role: checked.role } : {}),
      ...(checked.promptTemplate !== undefined
        ? { promptTemplate: checked.promptTemplate }
        : {}),
      ...(checked.pipelinePosition !== undefined
        ? { pipelinePosition: checked.pipelinePosition }
        : {}),
      ...(checked.capabilities !== undefined
        ? { capabilities: checked.capabilities }
        : {}),
      updatedAt: new Date().toISOString(),
    };

    await this.storage.applyDurableBatch([
      {
        operation: "set",
        collection: this.collection,
        id: this.key(userId, id),
        data: updated,
        requireMatch: true,
        expectedData: existing,
      },
    ]);
    return updated;
  }

  async deleteDurable(userId: string, id: string): Promise<boolean> {
    if (!this.getById(userId, id)) return false;
    await this.storage.applyDurableBatch([
      {
        operation: "delete",
        collection: this.collection,
        id: this.key(userId, id),
      },
    ]);
    return true;
  }

  listByUser(userId: string): CustomAgentDefinition[] {
    return this.getByUser(userId);
  }

  /**
   * Whether `userId` may create another agent under their tier.
   * `maxCustomAgents`: `0` means the tier has none, `-1` means unlimited, a
   * positive number is the cap.
   */
  checkTierLimits(
    userId: string,
    user?: User,
  ): { allowed: boolean; reason?: string } {
    const resolvedUser = user ?? this.getUser(userId);
    if (!resolvedUser || resolvedUser.id !== userId) {
      return { allowed: false, reason: "User not found" };
    }

    const tierLimits = TIER_LIMITS[resolvedUser.tier];
    if (!tierLimits) {
      return { allowed: false, reason: "Unknown plan" };
    }

    const max = tierLimits.maxCustomAgents;
    if (max === 0) {
      return {
        allowed: false,
        reason: "Custom agents not available in this plan",
      };
    }
    if (max > 0 && this.countByUser(userId) >= max) {
      return {
        allowed: false,
        reason: `Maximum custom agents limit reached (${max})`,
      };
    }
    return { allowed: true };
  }

  /** The user's agent for a pipeline position. The owner is required. */
  getByPipelinePosition(
    userId: string,
    position: PipelinePosition,
  ): CustomAgentDefinition | undefined {
    return this.getByUser(userId).find(
      (agent) => agent.pipelinePosition === position,
    );
  }

  private getUser(userId: string): User | null {
    return this.storage.get<User>("users", userId);
  }

  private key(userId: string, agentId: string): string {
    return `${userId}:${agentId}`;
  }

  /** Ids are joined with ":" into a key, so they may not contain it. */
  private isUsableId(value: unknown): value is string {
    return typeof value === "string" && value !== "" && !value.includes(":");
  }

  private assertUserId(userId: string): void {
    if (!this.isUsableId(userId)) {
      throw new CustomAgentValidationError("A valid user id is required");
    }
  }

  private validateName(label: string, value: unknown, max: number): string {
    if (typeof value !== "string") {
      throw new CustomAgentValidationError(`${label} must be a string`);
    }
    const trimmed = value.trim();
    if (trimmed === "") {
      throw new CustomAgentValidationError(`${label} must not be empty`);
    }
    if (trimmed.length > max) {
      throw new CustomAgentValidationError(
        `${label} must be at most ${max} characters`,
      );
    }
    return trimmed;
  }

  private validatePrompt(value: unknown): string {
    if (typeof value !== "string") {
      throw new CustomAgentValidationError("promptTemplate must be a string");
    }
    const trimmed = value.trim();
    if (trimmed.length > CUSTOM_AGENT_LIMITS.promptTemplateMax) {
      throw new CustomAgentValidationError(
        `promptTemplate must be at most ${CUSTOM_AGENT_LIMITS.promptTemplateMax} characters`,
      );
    }
    return trimmed;
  }

  private validatePosition(value: unknown): PipelinePosition {
    if (
      typeof value !== "string" ||
      !PIPELINE_POSITIONS.includes(value as PipelinePosition)
    ) {
      // An unrecognised value is an error, never a silent default.
      throw new CustomAgentValidationError(
        "pipelinePosition is not recognised",
      );
    }
    return value as PipelinePosition;
  }

  private validateCapabilities(
    value: unknown,
  ): CustomAgentDefinition["capabilities"] {
    if (!Array.isArray(value)) {
      throw new CustomAgentValidationError("capabilities must be an array");
    }
    const known = new Set<string>(AGENT_CAPABILITIES);
    const seen = new Set<string>();
    for (const item of value) {
      if (typeof item !== "string" || !known.has(item)) {
        throw new CustomAgentValidationError("A capability is not recognised");
      }
      seen.add(item);
    }
    return [...seen] as CustomAgentDefinition["capabilities"];
  }

  private validateCreate(
    input: CreateCustomAgentInput,
  ): CreateCustomAgentInput {
    if (input === null || typeof input !== "object") {
      throw new CustomAgentValidationError("Input must be an object");
    }
    return {
      name: this.validateName("name", input.name, CUSTOM_AGENT_LIMITS.nameMax),
      role: this.validateName("role", input.role, CUSTOM_AGENT_LIMITS.roleMax),
      ...(input.promptTemplate !== undefined
        ? { promptTemplate: this.validatePrompt(input.promptTemplate) }
        : {}),
      ...(input.pipelinePosition !== undefined
        ? { pipelinePosition: this.validatePosition(input.pipelinePosition) }
        : {}),
      capabilities: this.validateCapabilities(input.capabilities),
    };
  }

  private validateUpdate(
    updates: UpdateCustomAgentInput,
  ): UpdateCustomAgentInput {
    if (updates === null || typeof updates !== "object") {
      throw new CustomAgentValidationError("Input must be an object");
    }
    return {
      ...(updates.name !== undefined
        ? {
            name: this.validateName(
              "name",
              updates.name,
              CUSTOM_AGENT_LIMITS.nameMax,
            ),
          }
        : {}),
      ...(updates.role !== undefined
        ? {
            role: this.validateName(
              "role",
              updates.role,
              CUSTOM_AGENT_LIMITS.roleMax,
            ),
          }
        : {}),
      ...(updates.promptTemplate !== undefined
        ? { promptTemplate: this.validatePrompt(updates.promptTemplate) }
        : {}),
      ...(updates.pipelinePosition !== undefined
        ? { pipelinePosition: this.validatePosition(updates.pipelinePosition) }
        : {}),
      ...(updates.capabilities !== undefined
        ? { capabilities: this.validateCapabilities(updates.capabilities) }
        : {}),
    };
  }

  private buildDefinition(
    userId: string,
    input: CreateCustomAgentInput,
  ): CustomAgentDefinition {
    const now = new Date().toISOString();
    return {
      id: this.generateId(),
      name: input.name,
      role: input.role,
      promptTemplate: input.promptTemplate,
      pipelinePosition: input.pipelinePosition,
      capabilities: input.capabilities,
      createdAt: now,
      updatedAt: now,
      createdBy: userId,
    };
  }

  private generateId(): string {
    return `agent-${randomBytes(8).toString("hex")}`;
  }
}
