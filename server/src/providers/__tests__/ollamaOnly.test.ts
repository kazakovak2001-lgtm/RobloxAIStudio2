/**
 * Ollama-only enforcement.
 *
 * Decision (owner, 2026-12-02): Ollama is the only permitted LLM provider.
 * Cloud API keys in the environment must never change provider selection, no
 * cloud provider may be constructed, and an explicit request for a cloud
 * provider must be refused as unsatisfied rather than silently resolved.
 */

import { describe, it, expect, afterEach, beforeEach } from "vitest";
import {
  LLMProviderFactory,
  findCloudConfiguration,
  shouldRefuseStartupWithCloudConfiguration,
} from "../providerFactory";

const ENV_KEYS = [
  "DEFAULT_PROVIDER",
  "DEFAULT_MODEL",
  "OPENAI_API_KEY",
  "OPENAI_MODEL",
  "OPENAI_BASE_URL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_MODEL",
  "GEMINI_API_KEY",
  "GEMINI_MODEL",
  "GROQ_API_KEY",
  "GROQ_MODEL",
  "OPENROUTER_API_KEY",
  "OPENROUTER_MODEL",
  "OLLAMA_URL",
  "OLLAMA_BASE_URL",
  "OLLAMA_MODEL",
  "OLLAMA_LOCAL",
  "OLLAMA_TIMEOUT_MS",
] as const;

const CLOUD_KEYS = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GROQ_API_KEY",
  "OPENROUTER_API_KEY",
] as const;

function clearEnv(): void {
  for (const key of ENV_KEYS) delete process.env[key];
}

describe("Ollama-only provider enforcement", () => {
  beforeEach(clearEnv);
  afterEach(clearEnv);

  it.each(CLOUD_KEYS)(
    "ignores %s: a cloud key alone never creates a provider",
    (key) => {
      process.env[key] = "test-key-not-real";
      const result = LLMProviderFactory.create();
      expect(result.provider).toBeNull();
      expect(result.mode).toBe("none");
    },
  );

  it("a cloud key does not override a configured Ollama endpoint", () => {
    process.env.OPENAI_API_KEY = "test-key-not-real";
    process.env.ANTHROPIC_API_KEY = "test-key-not-real";
    process.env.OLLAMA_URL = "http://127.0.0.1:11434";
    process.env.OLLAMA_MODEL = "qwen2.5-coder:3b";

    const result = LLMProviderFactory.create();

    expect(result.mode).toBe("ollama");
    expect(result.provider!.name).toBe("ollama");
    expect(result.model).toBe("qwen2.5-coder:3b");
  });

  it.each([
    ["openai", "OPENAI_API_KEY"],
    ["anthropic", "ANTHROPIC_API_KEY"],
    ["gemini", "GEMINI_API_KEY"],
    ["groq", "GROQ_API_KEY"],
    ["openrouter", "OPENROUTER_API_KEY"],
  ])(
    "refuses an explicit DEFAULT_PROVIDER=%s even when its key is present",
    (provider, keyName) => {
      process.env.DEFAULT_PROVIDER = provider;
      process.env[keyName] = "test-key-not-real";

      const result = LLMProviderFactory.create();

      expect(result.provider).toBeNull();
      expect(result.mode).toBe("none");
      expect(result.unsatisfied).toBe(true);
      expect(result.unsatisfiedReason).toMatch(/Ollama/);
    },
  );

  it("refuses an explicit cloud request even with a usable Ollama endpoint", () => {
    process.env.DEFAULT_PROVIDER = "openai";
    process.env.OPENAI_API_KEY = "test-key-not-real";
    process.env.OLLAMA_URL = "http://127.0.0.1:11434";
    process.env.OLLAMA_MODEL = "qwen2.5-coder:3b";

    const result = LLMProviderFactory.create();

    expect(result.provider).toBeNull();
    expect(result.unsatisfied).toBe(true);
  });

  it("resolves Ollama from an explicit DEFAULT_PROVIDER", () => {
    process.env.DEFAULT_PROVIDER = "ollama";
    process.env.OLLAMA_URL = "http://127.0.0.1:11434";
    process.env.OLLAMA_MODEL = "qwen2.5-coder:3b";

    const result = LLMProviderFactory.create();

    expect(result.mode).toBe("ollama");
    expect(result.unsatisfied).toBeUndefined();
  });

  it("with Ollama unconfigured, a cloud key yields no provider (fail closed)", () => {
    process.env.ANTHROPIC_API_KEY = "test-key-not-real";

    const result = LLMProviderFactory.create();

    expect(result.provider).toBeNull();
    expect(result.mode).toBe("none");
  });
});

describe("cloud configuration startup refusal", () => {
  it("names each cloud credential present, never its value", () => {
    const findings = findCloudConfiguration({
      OPENAI_API_KEY: "test-key-not-real",
      GOOGLE_API_KEY: "test-key-not-real",
      OLLAMA_URL: "http://127.0.0.1:11434",
    } as NodeJS.ProcessEnv);

    expect(findings).toEqual(["OPENAI_API_KEY", "GOOGLE_API_KEY"]);
    expect(findings.join(" ")).not.toContain("test-key-not-real");
  });

  it("flags a cloud DEFAULT_PROVIDER", () => {
    expect(
      findCloudConfiguration({ DEFAULT_PROVIDER: "Groq" } as NodeJS.ProcessEnv),
    ).toEqual(["DEFAULT_PROVIDER=groq"]);
  });

  it("finds nothing for an Ollama-only environment", () => {
    expect(
      findCloudConfiguration({
        DEFAULT_PROVIDER: "ollama",
        OLLAMA_URL: "http://127.0.0.1:11434",
      } as NodeJS.ProcessEnv),
    ).toEqual([]);
  });

  it("refuses startup with cloud configuration in production", () => {
    const env = { NODE_ENV: "production" } as NodeJS.ProcessEnv;
    expect(
      shouldRefuseStartupWithCloudConfiguration(["OPENAI_API_KEY"], env),
    ).toBe(true);
  });

  it("refuses startup with cloud configuration when REQUIRE_LLM_PROVIDER is true", () => {
    const env = { REQUIRE_LLM_PROVIDER: "true" } as NodeJS.ProcessEnv;
    expect(
      shouldRefuseStartupWithCloudConfiguration(["OPENAI_API_KEY"], env),
    ).toBe(true);
  });

  it("only warns in development, and never refuses without findings", () => {
    const dev = { NODE_ENV: "development" } as NodeJS.ProcessEnv;
    expect(
      shouldRefuseStartupWithCloudConfiguration(["OPENAI_API_KEY"], dev),
    ).toBe(false);
    expect(
      shouldRefuseStartupWithCloudConfiguration([], {
        NODE_ENV: "production",
      } as NodeJS.ProcessEnv),
    ).toBe(false);
  });
});
