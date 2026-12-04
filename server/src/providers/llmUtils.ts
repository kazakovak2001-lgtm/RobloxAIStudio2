/**
 * LLM utility functions — timeout, retry, centralized error handling.
 */

import { LLMError } from "../types/llm";

/**
 * A request was not answered in time. `stage` says where the clock ran out:
 *  - `connect`: no response headers within the timeout;
 *  - `response_body`: the response stream stopped producing data for a full
 *    timeout window (idle timeout, measured per chunk, not per generation).
 * Retryable, as timeouts always were.
 */
export class LLMTimeoutError extends LLMError {
  constructor(
    message: string,
    public readonly stage: "connect" | "response_body",
    public readonly timeoutMs: number,
  ) {
    super(message, "unknown", undefined, true);
    this.name = "LLMTimeoutError";
  }
}

/**
 * The caller cancelled the request through `signal`, or an agent deadline did.
 * Terminal: never retried, and no new attempt is started after it.
 */
export class LLMAbortedError extends LLMError {
  constructor() {
    super("Request aborted by caller", "unknown", undefined, false);
    this.name = "LLMAbortedError";
  }
}

/**
 * Wrap a fetch call with a connect timeout (response headers only).
 *
 * Kept for non-streaming callers. A streamed body needs `openGuardedRequest`,
 * because this timer is cleared as soon as headers arrive.
 */
export async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Response> {
  if (signal?.aborted) throw new LLMAbortedError();
  const controller = new AbortController();
  const onCallerAbort = (): void => controller.abort();
  signal?.addEventListener("abort", onCallerAbort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (err) {
    if (signal?.aborted) throw new LLMAbortedError();
    if (timedOut || (err instanceof Error && err.name === "AbortError")) {
      throw new LLMTimeoutError(
        `Request timed out after ${timeoutMs}ms`,
        "connect",
        timeoutMs,
      );
    }
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onCallerAbort);
  }
}

export interface GuardedRequestOptions {
  /** Connect timeout, and the idle timeout between body chunks. */
  timeoutMs: number;
  /** Caller cancellation; aborts headers and body alike. */
  signal?: AbortSignal;
}

export interface GuardedRequest {
  readonly response: Response;
  /** Next body chunk, or `null` at end of body (or when there is no body). */
  nextChunk(): Promise<Uint8Array | null>;
  /** Whole body as text. Every chunk is subject to the idle timeout. */
  readText(): Promise<string>;
  /** Frees timers and listeners and cancels any unread body. Idempotent. */
  release(): void;
}

/**
 * Starts a request whose connect phase and body phase are both bounded.
 *
 * - Connect: `timeoutMs` until headers arrive. Then the timer is not used again.
 * - Body: each `nextChunk` must produce data within `timeoutMs`, or the request
 *   is aborted and the read fails with `LLMTimeoutError("response_body")`. A
 *   slow stream that keeps producing tokens is not cut.
 * - Cancellation: `signal` aborts the underlying fetch, so the socket is closed,
 *   not only forgotten. The failure is `LLMAbortedError`.
 *
 * Timers are cleared by `release()`, which callers must reach in a `finally`.
 */
export async function openGuardedRequest(
  url: string,
  init: RequestInit,
  opts: GuardedRequestOptions,
): Promise<GuardedRequest> {
  const { timeoutMs, signal } = opts;
  if (signal?.aborted) throw new LLMAbortedError();

  const controller = new AbortController();
  let failure: LLMError | null = null;
  let rejectFailed!: (err: LLMError) => void;
  const failed = new Promise<never>((_, reject) => (rejectFailed = reject));
  failed.catch(() => undefined); // only awaited while a read or connect is pending

  // First failure wins. Every failure aborts the socket, so the server sees the close.
  const fail = (err: LLMError): void => {
    if (failure) return;
    failure = err;
    rejectFailed(err);
    controller.abort();
  };
  const onCallerAbort = (): void => fail(new LLMAbortedError());
  signal?.addEventListener("abort", onCallerAbort, { once: true });

  let connectTimer: ReturnType<typeof setTimeout> | undefined = setTimeout(
    () =>
      fail(
        new LLMTimeoutError(
          `Request timed out after ${timeoutMs}ms`,
          "connect",
          timeoutMs,
        ),
      ),
    timeoutMs,
  );
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  const cleanupListeners = (): void => {
    if (connectTimer !== undefined) clearTimeout(connectTimer);
    connectTimer = undefined;
    if (idleTimer !== undefined) clearTimeout(idleTimer);
    idleTimer = undefined;
    signal?.removeEventListener("abort", onCallerAbort);
  };

  let response: Response;
  try {
    response = await Promise.race([
      fetch(url, { ...init, signal: controller.signal }),
      failed,
    ]);
  } catch (err) {
    cleanupListeners();
    throw failure ?? err;
  }
  if (connectTimer !== undefined) clearTimeout(connectTimer);
  connectTimer = undefined;

  // The reader is created on first use, so a caller that never reads the body
  // leaves it unlocked, and `release()` then only closes the socket.
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let released = false;

  const nextChunk = async (): Promise<Uint8Array | null> => {
    if (failure) throw failure;
    if (!reader) {
      const body = response.body;
      if (!body) return null;
      reader = body.getReader();
    }
    idleTimer = setTimeout(
      () =>
        fail(
          new LLMTimeoutError(
            `Response stream idle for ${timeoutMs}ms`,
            "response_body",
            timeoutMs,
          ),
        ),
      timeoutMs,
    );
    try {
      const result = await Promise.race([reader.read(), failed]);
      if (result.done) return null;
      return result.value;
    } catch (err) {
      throw failure ?? err;
    } finally {
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      idleTimer = undefined;
    }
  };

  return {
    response,
    nextChunk,
    async readText(): Promise<string> {
      const decoder = new TextDecoder();
      let text = "";
      for (;;) {
        const chunk = await nextChunk();
        if (chunk === null) break;
        text += decoder.decode(chunk, { stream: true });
      }
      return text + decoder.decode();
    },
    release(): void {
      if (released) return;
      released = true;
      cleanupListeners();
      // Cancelling an unread body closes the connection. After a full read it is a no-op.
      // Cleanup must never throw into the caller's `finally`, even if the reader is already gone.
      try {
        reader?.cancel().catch(() => undefined);
      } catch {
        /* reader already released or not cancellable */
      }
      if (!controller.signal.aborted) controller.abort();
    },
  };
}

/**
 * Retry logic with exponential backoff.
 *
 * `signal` stops the loop: no new attempt starts once it fires, and a pending
 * backoff wait ends early, so a cancelled request never leaves a timer behind.
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  maxRetries: number,
  provider: string,
  signal?: AbortSignal,
): Promise<T> {
  let lastError: Error | null = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (signal?.aborted) throw new LLMAbortedError();
    try {
      return await fn();
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      const isRetryable =
        err instanceof LLMError ? err.retryable : isTransientError(lastError);
      if (!isRetryable || attempt >= maxRetries) break;
      if (signal?.aborted) throw new LLMAbortedError();
      const delay = retryBackoffMs(attempt);
      await new Promise<void>((resolve) => {
        const onAbort = (): void => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, delay);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    }
  }
  if (signal?.aborted) throw new LLMAbortedError();
  if (lastError instanceof LLMError) throw lastError;
  throw new LLMError(
    lastError?.message ?? "Unknown error",
    provider,
    undefined,
    false,
  );
}

/** How long `withRetry` waits before retrying after attempt `attempt` (0-based). */
export function retryBackoffMs(attempt: number): number {
  return Math.min(1000 * Math.pow(2, attempt), 10000);
}

/**
 * AGENT-TIMEOUT-1. Upper bound on one `withRetry` call: `maxRetries + 1`
 * attempts, each bounded by `timeoutMs`, plus every backoff between them.
 *
 * This is the longest a provider may legitimately spend on one request. It is
 * not a prediction of how long a request takes.
 */
export function requestBudgetFor(
  timeoutMs: number,
  maxRetries: number,
): number {
  let total = (maxRetries + 1) * timeoutMs;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    total += retryBackoffMs(attempt);
  }
  return total;
}

function isTransientError(err: Error): boolean {
  const msg = err.message.toLowerCase();
  return (
    msg.includes("timeout") ||
    msg.includes("econnreset") ||
    msg.includes("429") ||
    msg.includes("503") ||
    msg.includes("502")
  );
}

/**
 * Parse an error response from a provider API.
 */
export function parseProviderError(
  provider: string,
  status: number,
  body: unknown,
): LLMError {
  const message =
    typeof body === "object" && body !== null
      ? ((body as Record<string, unknown>).error?.toString() ??
        (body as Record<string, unknown>).message?.toString() ??
        `HTTP ${status}`)
      : `HTTP ${status}`;
  const retryable = status === 429 || status === 502 || status === 503;
  return new LLMError(
    `${provider} API error: ${message}`,
    provider,
    status,
    retryable,
  );
}
