/**
 * executionSignal.ts
 *
 * Stage 3A-4C. Carries the run's existing AbortSignal down the async call
 * chain (PlanExecutor -> agent -> LLM provider) without adding a parameter to
 * every agent and caller. This is propagation, not a second cancellation
 * mechanism: the only cancellation signal is the AbortSignal the run already
 * owns. Code that makes a model call reads it here; code that accepts an
 * explicit `signal` keeps precedence.
 */

import { AsyncLocalStorage } from "node:async_hooks";

const store = new AsyncLocalStorage<{ readonly signal: AbortSignal }>();

/** Run `fn` with `signal` visible to every call it makes. */
export function runWithExecutionSignal<T>(
  signal: AbortSignal | undefined,
  fn: () => T,
): T {
  return signal ? store.run({ signal }, fn) : fn();
}

/** The signal of the run this call belongs to, if one exists. */
export function currentExecutionSignal(): AbortSignal | undefined {
  return store.getStore()?.signal;
}

/**
 * True when an error is the result of cancellation rather than a fault. A
 * DOMException or Error named AbortError, or the provider's LLMAbortedError,
 * counts. Anything else is an ordinary failure.
 */
export function isCancellationError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "AbortError" || error.name === "LLMAbortedError";
}

/**
 * The options with the run's signal filled in, when the caller gave none.
 * An explicit `signal` keeps precedence.
 */
export function withRunSignal<T extends { signal?: AbortSignal }>(
  options: T | undefined,
): T | undefined {
  const signal = options?.signal ?? currentExecutionSignal();
  if (!signal) return options;
  return { ...(options ?? ({} as T)), signal };
}
