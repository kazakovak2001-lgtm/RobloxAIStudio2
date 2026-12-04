import { afterEach, describe, expect, it, vi } from "vitest";
import {
  currentExecutionSignal,
  runWithExecutionSignal,
  withRunSignal,
} from "../../core/runtime/executionSignal";
import { BaseAgent } from "./BaseAgent";
import { OllamaProvider } from "../../providers/ollama";
import { LLMAbortedError } from "../../providers/llmUtils";
import { PlannerEngine } from "../../planning/core/PlannerEngine";
import { PlanExecutor } from "../../planning/execution/PlanExecutor";
import { RunLifecycle } from "../../planning/execution/RunLifecycle";
import { runDeterministicService } from "../../planning/execution/deterministicServices";
import { GAME_GENERATION_PIPELINE } from "../../planning/core/pipelineDefinition";

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Mock fetch: never answers, rejects with AbortError when its signal aborts. */
function hangingFetch(calls: { signal?: AbortSignal }[]) {
  return vi.fn((_url: string, init?: RequestInit) => {
    calls.push({ signal: init?.signal ?? undefined });
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        const err = new Error("The operation was aborted.");
        err.name = "AbortError";
        reject(err);
      });
    });
  });
}

describe("STAGE 3A-4C signal carrier", () => {
  it("makes the signal visible inside nested async calls and not after", async () => {
    const controller = new AbortController();
    const seen = await runWithExecutionSignal(controller.signal, async () => {
      await Promise.resolve();
      return currentExecutionSignal();
    });
    expect(seen).toBe(controller.signal);
    expect(currentExecutionSignal()).toBeUndefined();
  });

  it("gives an explicit signal precedence over the ambient one", async () => {
    const ambient = new AbortController();
    const explicit = new AbortController();
    await runWithExecutionSignal(ambient.signal, () => {
      expect(withRunSignal({ signal: explicit.signal })?.signal).toBe(
        explicit.signal,
      );
      expect(withRunSignal({})?.signal).toBe(ambient.signal);
    });
  });
});

describe("STAGE 3A-4C Ollama provider aborts its fetch", () => {
  it("aborts an in-flight request and reports LLMAbortedError, once", async () => {
    const calls: { signal?: AbortSignal }[] = [];
    const fetchMock = hangingFetch(calls);
    vi.stubGlobal("fetch", fetchMock);
    const provider = new OllamaProvider({
      baseURL: "http://mock.invalid",
      timeout: 60000,
      maxRetries: 3,
    });
    const controller = new AbortController();
    const pending = provider.generate("p", { signal: controller.signal });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled());
    controller.abort();
    await expect(pending).rejects.toBeInstanceOf(LLMAbortedError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(calls[0].signal?.aborted).toBe(true);
  });

  it("refuses to start when the signal is already aborted, with no request", async () => {
    const calls: { signal?: AbortSignal }[] = [];
    const fetchMock = hangingFetch(calls);
    vi.stubGlobal("fetch", fetchMock);
    const provider = new OllamaProvider({ baseURL: "http://mock.invalid" });
    const controller = new AbortController();
    controller.abort();
    await expect(
      provider.generate("p", { signal: controller.signal }),
    ).rejects.toBeInstanceOf(LLMAbortedError);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

class ProbeAgent extends BaseAgent {
  readonly name = "probe";
  readonly calls: string[] = [];
  protected async process(_input: unknown): Promise<Record<string, unknown>> {
    return {};
  }
  async ask(options?: { signal?: AbortSignal }) {
    return this.generateWithRetry("p", [], { fallback: true }, options);
  }
}

describe("STAGE 3A-4C agent to provider propagation", () => {
  it("passes the run signal to the LLM call and a cancel is not retried or faked", async () => {
    const agent = new ProbeAgent({ maxRetries: 3 });
    const seen: (AbortSignal | undefined)[] = [];
    agent.setLLM({
      generate: (_prompt: string, options?: { signal?: AbortSignal }) => {
        seen.push(options?.signal);
        return new Promise<string>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () =>
            reject(new LLMAbortedError()),
          );
        });
      },
    } as never);
    const controller = new AbortController();
    const started = Date.now();
    const run = runWithExecutionSignal(controller.signal, () => agent.ask());
    await vi.waitFor(() => expect(seen.length).toBe(1));
    expect(seen[0]).toBe(controller.signal);
    controller.abort();
    await expect(run).rejects.toBeInstanceOf(LLMAbortedError);
    expect(seen.length).toBe(1);
    expect(Date.now() - started).toBeLessThan(900);
  });
});

describe("STAGE 3A-4C PlanExecutor cancels a running generation", () => {
  const TOTAL = GAME_GENERATION_PIPELINE.nodes.length;

  it("cancel during a running LLM call stops the run, with no next node and no done node", async () => {
    const plan = new PlannerEngine().createPlan({
      intent: "g",
      constraints: [],
    });
    const lifecycle = new RunLifecycle();
    const calls: string[] = [];
    const result = await new PlanExecutor().executePlan(
      plan.planId,
      plan.graph,
      (agent) => {
        calls.push(agent);
        if (calls.length > 1) {
          return Promise.resolve({ ok: true });
        }
        const signal = currentExecutionSignal();
        return new Promise((_resolve, reject) => {
          // Cancel arrives while this node's LLM call is in flight.
          setTimeout(() => lifecycle.request("cancel"), 0);
          signal?.addEventListener("abort", () =>
            reject(new LLMAbortedError()),
          );
        });
      },
      {
        stopOnFailure: false,
        serviceExecutor: runDeterministicService,
        boundary: () => lifecycle.boundary(),
        signal: lifecycle.signal,
      },
    );
    expect(result.stopReason).toBe("cancelled");
    expect(calls.length).toBe(1);
    expect(result.completedNodes).toBe(0);
    expect(result.success).toBe(false);
    expect(result.completedNodes).toBeLessThan(TOTAL);
  });

  it("a repeated cancel changes nothing and leaves the run cancelled", async () => {
    const lifecycle = new RunLifecycle();
    expect(lifecycle.request("cancel").accepted).toBe(true);
    const second = lifecycle.request("cancel");
    expect(second).toMatchObject({
      accepted: true,
      changed: false,
      state: "cancelled",
    });
    expect(lifecycle.request("resume").accepted).toBe(false);
    expect(lifecycle.request("pause").accepted).toBe(false);
  });
});
