/**
 * Ollama-only, request level: generation without a resolved provider must
 * end in a clear error. It must not complete with deterministic fallback
 * content presented as a generation.
 */

import { describe, it, expect, vi } from "vitest";
import { GameGenerationService } from "../projects/services/game-generation.service";
import { LLMProviderUnavailableError } from "../projects/services/game-generation.service";
import { InMemoryBlueprintRepository } from "../projects/repository/blueprint.repository";
import { BlueprintCache } from "../projects/cache/blueprint.cache";
import {
  StreamingUpdateHandler,
  PipelineEventEmitter,
} from "../socket/streaming";
import { AgentRegistry } from "../agents/core/AgentRegistry";
import { ArtifactStore } from "../pipeline/v2";

function buildService(provider: string | null) {
  const repository = new InMemoryBlueprintRepository();
  const prepareVersion = vi.spyOn(repository, "prepareVersion");
  const service = new GameGenerationService(
    repository,
    new BlueprintCache(),
    new StreamingUpdateHandler(),
    new PipelineEventEmitter(),
    null,
    new AgentRegistry(),
    new ArtifactStore(),
    undefined,
    { provider, ...(provider ? { model: "qwen2.5-coder:3b" } : {}) },
  );
  return { service, prepareVersion };
}

describe("generation request refusal without Ollama", () => {
  it("refuses to prepare a generation when no provider resolved", async () => {
    const { service, prepareVersion } = buildService(null);

    await expect(
      service.prepareGeneration("missing-blueprint", "user-1", "project-1"),
    ).rejects.toBeInstanceOf(LLMProviderUnavailableError);

    // Nothing durable is written for a refused generation.
    expect(prepareVersion).not.toHaveBeenCalled();
  });

  it("names Ollama in the refusal so the operator knows what to set", async () => {
    const { service } = buildService(null);

    const error = await service
      .prepareGeneration("missing-blueprint", "user-1", "project-1")
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(LLMProviderUnavailableError);
    expect((error as Error).message).toMatch(/Ollama/);
    expect((error as Error).message).toMatch(/OLLAMA_URL/);
  });

  it("does not refuse for the provider-resolved case (reaches the blueprint lookup)", async () => {
    const { service } = buildService("ollama");

    const error = await service
      .prepareGeneration("missing-blueprint", "user-1", "project-1")
      .catch((e: unknown) => e);

    expect(error).not.toBeInstanceOf(LLMProviderUnavailableError);
    expect((error as Error).message).toMatch(/Blueprint not found/);
  });
});
