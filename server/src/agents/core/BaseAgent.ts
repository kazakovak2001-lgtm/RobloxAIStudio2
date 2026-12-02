import {
  createDefaultPromptTemplateRegistry,
  type PromptTemplateRegistry,
} from "../../ai/promptTemplates";
import { createDefaultPromptEngine, type PromptEngine } from "../../ai/prompts";
import {
  currentExecutionSignal,
  isCancellationError,
  withRunSignal,
} from "../../core/runtime/executionSignal";

export interface AgentConfig {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  maxRetries?: number;
  timeout?: number;
}

export interface AgentInput {
  [key: string]: unknown;
}

export interface AgentOutput {
  [key: string]: unknown;
}

export interface AgentResult<T = AgentOutput> {
  success: boolean;
  data?: T;
  error?: string;
  attempts: number;
  duration: number;
  timestamp: Date;
  /** Stage 3A-4C. True when the call was cancelled, not failed. */
  cancelled?: true;
  /**
   * True when no LLM was available to this agent, so its output is
   * deterministic fallback content rather than model output. Callers must
   * never present such output as an AI generation.
   */
  usedFallback?: boolean;
}

export interface LLMOptions {
  temperature?: number;
  maxTokens?: number;
  model?: string;
  /**
   * JSON Schema the response must conform to, for providers that support
   * constrained decoding. Mirrors `LLMOptions.responseSchema` in types/llm.ts;
   * this interface is the narrower agent-facing seam. Providers without the
   * capability ignore it.
   */
  responseSchema?: Record<string, unknown>;
  /**
   * Server-authored instruction text, sent through the provider's own
   * system-role channel instead of folded into the user prompt string. See
   * `systemPromptFor`.
   */
  system?: string;
  /**
   * Cancellation for the provider request. Set by the deadline wrapper, which
   * aborts it when the step's deadline fires. Mirrors `LLMOptions.signal`.
   */
  signal?: AbortSignal;
}

/** The provider surface an agent uses. `requestBudgetMs` is optional. */
export interface DeadlineAwareLLM {
  generate(prompt: string, options?: LLMOptions): Promise<string>;
  requestBudgetMs?(options?: LLMOptions): number;
}

/**
 * AGENT-TIMEOUT-1. Slack added on top of the provider's own budget, so the
 * agent deadline only fires once the provider has had every attempt it is
 * entitled to and the call is still unresolved.
 */
export const AGENT_CALL_DEADLINE_MARGIN_MS = 5000;

/**
 * An LLM call outlived its deadline. Terminal for the step: the provider has
 * already spent its own retries, so retrying the whole step would multiply
 * the wait rather than recover.
 */
export class AgentCallDeadlineError extends Error {
  constructor(
    public readonly agent: string,
    public readonly deadlineMs: number,
    public readonly providerBudgetMs: number,
  ) {
    super(
      `${agent} LLM call exceeded its ${deadlineMs}ms deadline (provider budget ${providerBudgetMs}ms)`,
    );
    this.name = "AgentCallDeadlineError";
  }
}

/**
 * Bound every `generate` call by the provider's budget plus a margin.
 *
 * Needed because `fetchWithTimeout` only covers waiting for response headers:
 * once they arrive the timer is cleared, so a stalled response body or stream
 * could hang a step, and with it the serialized generation queue, forever.
 *
 * This frees the step; it does not cancel the request, which agents cannot
 * abort. A provider without `requestBudgetMs` is returned unchanged.
 */
function withCallDeadline(
  llm: DeadlineAwareLLM,
  agent: string,
): DeadlineAwareLLM {
  const budgetOf = llm.requestBudgetMs?.bind(llm);
  if (!budgetOf) return llm;
  return {
    requestBudgetMs: budgetOf,
    generate(prompt, options) {
      const budget = budgetOf(options);
      if (!Number.isFinite(budget) || budget <= 0) {
        return Promise.reject(
          new Error(
            `${agent} provider reported an invalid request budget: ${budget}`,
          ),
        );
      }
      const deadline = budget + AGENT_CALL_DEADLINE_MARGIN_MS;
      // AUDIT-07 / fix-04. The step is freed at the deadline AND the provider
      // is told to cancel its request, so no orphaned generation keeps running.
      const controller = new AbortController();
      const callerSignal = options?.signal;
      const onCallerAbort = (): void => controller.abort();
      callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expired = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          // Reject first, so the step sees the deadline error rather than the
          // abort error the provider raises once its request is cancelled.
          reject(new AgentCallDeadlineError(agent, deadline, budget));
          controller.abort();
        }, deadline);
      });
      return Promise.race([
        llm.generate(prompt, { ...options, signal: controller.signal }),
        expired,
      ]).finally(() => {
        clearTimeout(timer);
        callerSignal?.removeEventListener("abort", onCallerAbort);
      });
    },
  };
}

/** Shared registry instance — one per process, lazily initialised. */
let _sharedRegistry: PromptTemplateRegistry | null = null;
function getSharedRegistry(): PromptTemplateRegistry {
  if (!_sharedRegistry) {
    _sharedRegistry = createDefaultPromptTemplateRegistry();
  }
  return _sharedRegistry;
}

/** Shared PromptEngine — production prompt source. */
let _sharedEngine: PromptEngine | null = null;
function getSharedEngine(): PromptEngine {
  if (!_sharedEngine) {
    _sharedEngine = createDefaultPromptEngine();
  }
  return _sharedEngine;
}

export abstract class BaseAgent {
  public abstract readonly name: string;
  public abstract readonly description: string;
  public abstract readonly inputSchema: Record<string, unknown>;
  public abstract readonly outputSchema: Record<string, unknown>;

  protected maxRetries = 3;
  protected timeout = 30000;
  protected llm?: DeadlineAwareLLM;

  /** Per-agent override; falls back to shared default registry. */
  private _templateRegistry?: PromptTemplateRegistry;

  /**
   * Set when this run produced deterministic fallback content instead of
   * model output. Reset at the start of every execute() attempt so it always
   * describes the run being reported.
   *
   * Every concrete agent guards its own LLM call with `if (!this.llm) return
   * fallback` before reaching generateWithRetry, so execute() also derives
   * this from the absence of a provider. That is deliberately conservative:
   * it can over-report fallback, never under-report it.
   */
  private _usedFallback = false;

  constructor(config?: Partial<AgentConfig>) {
    if (config?.maxRetries) this.maxRetries = config.maxRetries;
    if (config?.timeout) this.timeout = config.timeout;
  }

  /**
   * Wire an LLM provider into this agent.
   * Called by AgentRegistry after all agents are instantiated.
   */
  setLLM(llm: DeadlineAwareLLM): void {
    this.llm = withCallDeadline(llm, this.name);
  }

  /**
   * Whether a provider is wired into this agent.
   *
   * AGENT-CONTRACT-1 needs this before execution, so a definition that
   * requires a model can refuse rather than discover the absence afterwards by
   * inspecting whatever the fallback produced.
   */
  hasLLM(): boolean {
    return this.llm !== undefined;
  }

  /**
   * How many times `execute` will run `process` before giving up.
   *
   * Subclasses may lower this through the constructor, so the declared
   * `maxAttempts` in AGENT-CONTRACT-1 is reconciled against this rather than
   * against the class default.
   */
  attemptCeiling(): number {
    return this.maxRetries;
  }

  /**
   * Override the prompt template registry for this agent.
   * If not set, uses the shared default registry.
   */
  setTemplateRegistry(registry: PromptTemplateRegistry): void {
    this._templateRegistry = registry;
  }

  /**
   * Render a prompt from the registry for this agent's type.
   * Agents call this instead of building prompts inline.
   *
   * @param vars   Variable map for {{key}} substitution
   * @param part   "user" (default) or "system"
   * @returns rendered string, or null if no template is registered
   */
  protected renderPrompt(
    vars: Record<string, string>,
    part: "user" | "system" = "user",
  ): string | null {
    const registry = this._templateRegistry ?? getSharedRegistry();
    const agentType = this.agentTypeKey();
    if (!agentType) return null;
    return part === "system"
      ? registry.renderSystem(agentType, vars)
      : registry.render(agentType, vars);
  }

  /**
   * The server-authored instruction text for this agent's rendered prompt,
   * for callers that want to send it through the provider's own system-role
   * channel (`LLMOptions.system`) rather than folded into the user prompt.
   *
   * Mirrors buildPrompt()'s own template lookup (PromptEngine → legacy
   * registry) so the two never disagree about which template is active.
   * Vars are still interpolated here only because PromptEngine's registered
   * system templates carry no `{{variable}}` placeholders — no untrusted
   * value can enter this string. Returns null when no template is
   * registered for this agent type.
   */
  protected systemPromptFor(vars: Record<string, string>): string | null {
    const agentType = this.agentTypeKey();
    if (agentType) {
      const engine = getSharedEngine();
      const result = engine.render(agentType, vars);
      if (result.success) return result.system || null;
    }
    return this.renderPrompt(vars, "system");
  }

  /**
   * Build a full prompt by combining system + user sections.
   * Priority: PromptEngine (versioned) → PromptTemplateRegistry (legacy) → null
   */
  protected buildPrompt(vars: Record<string, string>): string | null {
    // 1. Try PromptEngine (production source with versioning + validation)
    const agentType = this.agentTypeKey();
    if (agentType) {
      const engine = getSharedEngine();
      const result = engine.render(agentType, vars);
      if (result.success) {
        return [result.system, result.prompt].filter(Boolean).join("\n\n");
      }
    }

    // 2. Fallback to legacy PromptTemplateRegistry
    const system = this.renderPrompt(vars, "system");
    const user = this.renderPrompt(vars, "user");
    if (!system && !user) return null;
    return [system, user].filter(Boolean).join("\n\n");
  }

  /**
   * Map this agent's display name to its registry key.
   * Override in subclasses if the registry key differs from the name.
   */
  protected agentTypeKey(): string | null {
    const map: Record<string, string> = {
      Requirements: "requirements",
      Planner: "planner",
      GameDesigner: "game_designer",
      RobloxArchitect: "roblox_architect",
      LuaGenerator: "lua_generator",
      UIGenerator: "ui_generator",
      AssetPlanner: "asset_planner",
      Orchestrator: "orchestrator",
      Database: "database",
      Documentation: "documentation",
      Tester: "tester",
      Debug: "debug",
      Performance: "performance",
    };
    return map[this.name] ?? null;
  }

  async execute(input: AgentInput): Promise<AgentResult<AgentOutput>> {
    const startTime = Date.now();
    let attempts = 0;
    let lastError: Error | null = null;

    while (attempts < this.maxRetries) {
      attempts++;
      this._usedFallback = false;
      try {
        const data = await this.process(input);
        const usedFallback = this._usedFallback || !this.llm;
        return {
          success: true,
          data: data as AgentOutput,
          attempts,
          duration: Date.now() - startTime,
          timestamp: new Date(),
          ...(usedFallback ? { usedFallback: true } : {}),
        };
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        // AGENT-TIMEOUT-1. The provider already spent its own retries.
        if (lastError instanceof AgentCallDeadlineError) break;
        // Stage 3A-4C. A cancelled run is not retried and not delayed.
        if (
          isCancellationError(lastError) ||
          currentExecutionSignal()?.aborted
        ) {
          return {
            success: false,
            error: "Cancelled",
            cancelled: true,
            attempts,
            duration: Date.now() - startTime,
            timestamp: new Date(),
          };
        }
        if (attempts < this.maxRetries) {
          await this.delay(1000 * attempts);
        }
      }
    }

    return {
      success: false,
      error: lastError?.message || "Unknown error",
      attempts,
      duration: Date.now() - startTime,
      timestamp: new Date(),
    };
  }

  async retry(
    input: AgentInput,
    _error?: string,
  ): Promise<AgentResult<AgentOutput>> {
    return this.execute(input);
  }

  protected abstract process(
    input: AgentInput,
  ): Promise<Record<string, unknown>>;

  /**
   * Call the LLM with automatic retry on invalid/incomplete JSON output.
   *
   * Execution contract (per task spec):
   *   1. First call with the original prompt
   *   2. If required keys are missing → retry once with a stricter repair prompt
   *   3. If still missing after retry → throw so BaseAgent.execute() records failure
   *
   * Agents call this instead of `this.llm.generate()` directly.
   */
  protected async generateWithRetry(
    prompt: string,
    required: string[],
    fallback: Record<string, unknown>,
    options?: LLMOptions,
  ): Promise<Record<string, unknown>> {
    if (!this.llm) {
      this._usedFallback = true;
      return fallback;
    }

    // Lazily import to avoid circular dep at module load time
    const { LLMOutputParser } = await import("../../ai/outputParser");

    // ── Attempt 1 ──────────────────────────────────────────────────────────
    const raw1 = await this.llm.generate(prompt, withRunSignal(options));
    const parsed1 = LLMOutputParser.parseWithProvenance(
      raw1,
      required,
      fallback,
      this.name,
    );
    const result1 = parsed1.data;
    const missing1 = LLMOutputParser.validateKeys(result1, required);
    if (missing1.length === 0) {
      // Calling the model is not the same as the model authoring the result.
      // An unparseable response substitutes the whole fallback, and a missing
      // required key is repaired from it; either way the accepted artifact
      // depends on canned content and must not be reported as AI-authored.
      this.recordFallbackUsage(parsed1.fallbackUsage);
      return result1;
    }

    // ── Attempt 2: stricter repair prompt ──────────────────────────────────
    console.warn(
      `[${this.name}] First attempt missing keys [${missing1.join(", ")}] — retrying with strict prompt`,
    );
    const retryPrompt = LLMOutputParser.buildRetryPrompt(
      prompt,
      raw1,
      required,
    );
    const raw2 = await this.llm.generate(
      retryPrompt,
      withRunSignal({ ...options, temperature: 0.1 }),
    );
    const parsed2 = LLMOutputParser.parseWithProvenance(
      raw2,
      required,
      fallback,
      this.name,
    );
    const result2 = parsed2.data;
    const missing2 = LLMOutputParser.validateKeys(result2, required);

    if (missing2.length > 0) {
      // Still invalid after retry — throw so the pipeline records step.failed
      throw new Error(
        `[${this.name}] LLM output still missing required keys after retry: [${missing2.join(", ")}]`,
      );
    }

    // Provenance describes the result actually returned. Attempt 1's output is
    // discarded, so its fallback usage must not colour a clean retry.
    this.recordFallbackUsage(parsed2.fallbackUsage);
    return result2;
  }

  /**
   * Mark this run as fallback-dependent unless the model authored everything.
   *
   * Kept separate so the rule lives in one place: any deterministic fallback
   * contribution, whole-object or per-key, disqualifies the result from being
   * reported as AI-authored.
   */
  private recordFallbackUsage(usage: "none" | "partial" | "full"): void {
    if (usage !== "none") {
      this._usedFallback = true;
    }
  }

  /**
   * Declare that this run substituted deterministic content of the agent's own
   * making, rather than content the model authored.
   *
   * `generateWithRetry` is not the only route to canned output. An agent that
   * post-validates the model's work and swaps in a safe replacement — as
   * LuaGeneratorAgent does when generated Lua fails the playability contract —
   * bypasses the parser entirely, so it must say so itself or the execution
   * would be reported as AI-authored.
   */
  protected markDeterministicFallback(): void {
    this._usedFallback = true;
  }

  protected delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
