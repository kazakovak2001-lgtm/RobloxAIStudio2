import type { LLMProvider } from "../types/llm";
import { OllamaProvider } from "./ollama";

/**
 * Ollama is the only permitted LLM provider (owner decision, 2026-12-02).
 *
 * `none` means no LLM is available. It is never a fallback to a cloud
 * provider, and no cloud provider class is constructed by this factory.
 */
export type ProviderMode = "ollama" | "none";

/**
 * Every value an operator may put in DEFAULT_PROVIDER. Cloud names are listed
 * so that an explicit request for one is reported by name and refused, not
 * reported as an unknown provider.
 */
export type RequestedProvider =
  ProviderMode | "openai" | "anthropic" | "gemini" | "openrouter" | "groq";

export interface ProviderFactoryResult {
  provider: LLMProvider | null;
  mode: ProviderMode;
  model: string;
  info: string;
  /**
   * The provider the operator explicitly requested through DEFAULT_PROVIDER,
   * when one was requested. Present even if it was refused or could not be
   * constructed.
   */
  requested?: RequestedProvider;
  /**
   * True when an explicitly requested provider could not be constructed or
   * was refused, and the process therefore has no LLM. This is what separates
   * "the operator asked for AI and did not get it" from "no provider was
   * configured". Never let this state be reported as a successful AI
   * generation.
   */
  unsatisfied?: boolean;
  /** Why the requested provider could not be constructed or was refused. */
  unsatisfiedReason?: string;
}

/** Default localhost endpoint used when Ollama is requested without a URL. */
const OLLAMA_DEFAULT_URL = "http://127.0.0.1:11434";

/**
 * Cloud provider names. An explicit DEFAULT_PROVIDER naming one of these is
 * refused by name. The name is never used to select a provider.
 */
const CLOUD_PROVIDER_NAMES = [
  "openai",
  "anthropic",
  "gemini",
  "openrouter",
  "groq",
] as const;

type CloudProviderName = (typeof CLOUD_PROVIDER_NAMES)[number];

function isCloudProviderName(value: string): value is CloudProviderName {
  return (CLOUD_PROVIDER_NAMES as readonly string[]).includes(value);
}

/**
 * Request timeout for Ollama, in milliseconds.
 *
 * Local models generate far more slowly than hosted ones, and a single
 * completion can legitimately outlast the provider's own default. An unset or
 * unusable value falls through to the provider default rather than silently
 * disabling the deadline.
 */
function resolveOllamaTimeout(): number | undefined {
  const raw = process.env.OLLAMA_TIMEOUT_MS?.trim();
  if (!raw) return undefined;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return parsed;
}

/**
 * Normalized provider response for cost tracking and observability.
 */
export interface ProviderResponse {
  text: string;
  json?: unknown;
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  cost: number;
  latencyMs: number;
  provider: string;
  model: string;
  finishReason: string;
}

/**
 * Estimated cost per 1K tokens (USD) for common models.
 *
 * Retained for the cost-tracking contract only. Ollama runs locally and is not
 * billed per token, so no entry here affects provider selection.
 */
const COST_PER_1K: Record<string, number> = {
  "gpt-4o": 0.005,
  "gpt-4o-mini": 0.00015,
  "gpt-4": 0.03,
  "claude-sonnet-4-20250514": 0.003,
  "claude-3-haiku-20240307": 0.00025,
  "gemini-2.5-flash": 0.00015,
  "gemini-1.5-pro": 0.00125,
  "llama3-8b-8192": 0.00005,
  "llama3-70b-8192": 0.00059,
  default: 0.001,
};

/**
 * Public-safe summary of how AI is (or is not) configured.
 *
 * Deliberately carries only the provider name, model name and whether an
 * explicit request went unsatisfied. It never carries endpoint URLs, API keys,
 * or prompt content, so it is safe on unauthenticated health output.
 */
export type LlmStatus = "connected" | "not_configured" | "unavailable";

export interface AiModeSummary {
  /**
   * Provider name when a provider resolved (`connected`); otherwise the same
   * value as `llmStatus`. Kept for compatibility: it replaces the former
   * `"stub"` label, which named a stub that does not run.
   */
  llm: string;
  /**
   * `connected`: a provider was constructed from configuration. Nothing is
   * probed here, so this is not a reachability check and no LLM is called.
   * `not_configured`: no provider was requested or configured.
   * `unavailable`: a provider was requested but refused or could not be
   * constructed.
   */
  llmStatus: LlmStatus;
  /** Model name, when a provider resolved. */
  model?: string;
  /** Provider explicitly requested through DEFAULT_PROVIDER, if any. */
  requested?: string;
  /** True when a requested provider was refused or could not be constructed. */
  unsatisfied?: boolean;
}

/**
 * Whether startup must be refused because no LLM resolved.
 *
 * Gated on the absence of a provider, not on `unsatisfied`. An empty
 * configuration produces `mode: "none"` with `unsatisfied` unset, and that is
 * exactly the case an operator setting REQUIRE_LLM_PROVIDER wants caught: a
 * release image that lost its provider configuration would otherwise start
 * normally and serve deterministic fallback content.
 */
export function shouldRefuseStartupWithoutProvider(
  result: ProviderFactoryResult,
  requireProvider: string | undefined,
): boolean {
  return result.provider === null && requireProvider === "true";
}

export function llmStatusOf(result: ProviderFactoryResult): LlmStatus {
  if (result.provider) return "connected";
  return result.unsatisfied ? "unavailable" : "not_configured";
}

export function describeAiMode(result: ProviderFactoryResult): AiModeSummary {
  const llmStatus = llmStatusOf(result);
  const summary: AiModeSummary = {
    llm: result.provider ? result.mode : llmStatus,
    llmStatus,
  };
  if (result.model) summary.model = result.model;
  if (result.requested) summary.requested = result.requested;
  if (result.unsatisfied) summary.unsatisfied = true;
  return summary;
}

export function estimateCost(model: string, totalTokens: number): number {
  const rate = COST_PER_1K[model] ?? COST_PER_1K.default;
  return Math.round(rate * (totalTokens / 1000) * 100000) / 100000;
}

/**
 * LLMProviderFactory — resolves the single permitted LLM provider (Ollama).
 *
 * Cloud API keys (OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY,
 * GROQ_API_KEY, OPENROUTER_API_KEY) are never read for selection.
 *
 * Priority order:
 *   DEFAULT_PROVIDER=ollama (explicit; cloud names are refused)
 *   1. OLLAMA_URL / OLLAMA_BASE_URL → Ollama at that endpoint
 *   2. OLLAMA_LOCAL=true            → Ollama at localhost
 *   3. (none)                       → stub mode, no LLM
 */
export class LLMProviderFactory {
  static create(): ProviderFactoryResult {
    const explicitProvider = process.env.DEFAULT_PROVIDER?.toLowerCase().trim();
    const defaultModel = process.env.DEFAULT_MODEL?.trim();

    if (explicitProvider && explicitProvider !== "none") {
      if (explicitProvider !== "ollama") {
        return refusedProviderResult(explicitProvider);
      }
      return this.createOllama(defaultModel);
    }

    // Automatic selection: Ollama only, and only when an endpoint was
    // configured. Nothing is selected from cloud credentials.
    const ollamaUrl = process.env.OLLAMA_URL ?? process.env.OLLAMA_BASE_URL;
    const ollamaModel = defaultModel ?? process.env.OLLAMA_MODEL ?? "llama3";
    if (ollamaUrl?.trim()) {
      return {
        provider: new OllamaProvider({
          baseURL: ollamaUrl.trim(),
          model: ollamaModel,
          timeout: resolveOllamaTimeout(),
        }),
        mode: "ollama",
        model: ollamaModel,
        info: `Ollama (url: ${ollamaUrl}, model: ${ollamaModel})`,
      };
    }

    if (process.env.OLLAMA_LOCAL === "true") {
      return {
        provider: new OllamaProvider({
          baseURL: OLLAMA_DEFAULT_URL,
          model: ollamaModel,
          timeout: resolveOllamaTimeout(),
        }),
        mode: "ollama",
        model: ollamaModel,
        info: `Ollama (localhost, model: ${ollamaModel})`,
      };
    }

    return {
      provider: null,
      mode: "none",
      model: "",
      info: "No LLM provider configured — AI generation is unavailable. Set OLLAMA_URL, or OLLAMA_LOCAL=true for a localhost Ollama, the only permitted LLM provider.",
    };
  }

  private static createOllama(model?: string): ProviderFactoryResult {
    // Ollama is keyless. An explicit request resolves to the configured
    // endpoint, or the provider's own localhost default.
    const url =
      process.env.OLLAMA_URL?.trim() ||
      process.env.OLLAMA_BASE_URL?.trim() ||
      OLLAMA_DEFAULT_URL;
    const m = model ?? process.env.OLLAMA_MODEL?.trim();
    if (!m) {
      const reason =
        "Ollama requires an explicit model — set OLLAMA_MODEL or DEFAULT_MODEL";
      return {
        provider: null,
        mode: "none",
        model: "",
        info: `Provider 'ollama' was explicitly requested but could not be constructed (${reason}) — no LLM is available.`,
        requested: "ollama",
        unsatisfied: true,
        unsatisfiedReason: reason,
      };
    }
    return {
      provider: new OllamaProvider({
        baseURL: url,
        model: m,
        timeout: resolveOllamaTimeout(),
      }),
      mode: "ollama",
      model: m,
      info: `Ollama (forced, url: ${url}, model: ${m})`,
      requested: "ollama",
    };
  }
}

/**
 * An explicit DEFAULT_PROVIDER that is not Ollama. It is refused, never
 * resolved, whether or not a credential for it is present.
 */
function refusedProviderResult(name: string): ProviderFactoryResult {
  if (isCloudProviderName(name)) {
    const reason = `cloud provider '${name}' is not permitted — Ollama is the only allowed LLM provider`;
    return {
      provider: null,
      mode: "none",
      model: "",
      info: `DEFAULT_PROVIDER '${name}' is refused (${reason}) — no LLM is available.`,
      requested: name,
      unsatisfied: true,
      unsatisfiedReason: reason,
    };
  }
  const reason =
    "unknown provider name — the only allowed LLM provider is 'ollama'";
  return {
    provider: null,
    mode: "none",
    model: "",
    info: `DEFAULT_PROVIDER '${name}' is refused (${reason}) — no LLM is available.`,
    unsatisfied: true,
    unsatisfiedReason: reason,
  };
}

/** Cloud credential variables. Read here only to detect and refuse them. */
const CLOUD_CREDENTIAL_ENV = [
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "OPENROUTER_API_KEY",
  "GROQ_API_KEY",
] as const;

/**
 * Names every cloud credential or cloud DEFAULT_PROVIDER present in the
 * environment. Used at startup only; the names are returned, never the values.
 */
export function findCloudConfiguration(env: NodeJS.ProcessEnv): string[] {
  const findings: string[] = [];
  for (const name of CLOUD_CREDENTIAL_ENV) {
    if (env[name]?.trim()) findings.push(name);
  }
  const explicit = env.DEFAULT_PROVIDER?.toLowerCase().trim();
  if (explicit && isCloudProviderName(explicit)) {
    findings.push(`DEFAULT_PROVIDER=${explicit}`);
  }
  return findings;
}

/**
 * Whether startup must stop because cloud configuration is present.
 *
 * Production and REQUIRE_LLM_PROVIDER=true refuse to start (fail closed).
 * Other environments start, and the cloud configuration is ignored with a
 * warning, so local development shells holding a cloud key keep working.
 */
export function shouldRefuseStartupWithCloudConfiguration(
  findings: readonly string[],
  env: NodeJS.ProcessEnv,
): boolean {
  if (findings.length === 0) return false;
  return env.NODE_ENV === "production" || env.REQUIRE_LLM_PROVIDER === "true";
}
