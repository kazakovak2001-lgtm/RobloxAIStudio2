/**
 * AUDIT-07 / fix-04. Ollama request lifecycle: connect, response-body and
 * stream-idle timeouts, and cancellation of orphaned requests.
 *
 * Every provider test here talks to a real local HTTP server (127.0.0.1,
 * ephemeral port) so the assertions observe the socket, not a mock of fetch.
 * No Ollama process, no cloud provider, no network beyond loopback.
 */

import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OllamaProvider } from "../ollama";
import {
  BaseAgent,
  AgentCallDeadlineError,
  type AgentInput,
  type DeadlineAwareLLM,
} from "../../agents/core/BaseAgent";

/** Typed-error assertions by class name, so this file imports cleanly before the classes exist. */
function errorName(e: unknown): string | undefined {
  return e instanceof Error ? e.name : undefined;
}

interface TestServer {
  url: string;
  /** Resolves once the server has observed that the client closed the socket. */
  closed: Promise<void>;
  close(): Promise<void>;
}

const servers: http.Server[] = [];

/**
 * Starts a loopback server. `handler` decides what the response looks like.
 * `closed` resolves when the client connection is torn down before the
 * handler finished, which is the observable signature of a cancelled request.
 */
async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<TestServer> {
  let markClosed!: () => void;
  const closed = new Promise<void>((resolve) => (markClosed = resolve));
  const server = http.createServer((req, res) => {
    req.on("close", () => {
      if (!res.writableEnded) markClosed();
    });
    handler(req, res);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    closed,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

/** Races a promise against a sentinel so a hung request fails the test instead of hanging it. */
function within<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const sentinel = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`HUNG: ${label} did not settle within ${ms}ms`)),
      ms,
    );
  });
  return Promise.race([p, sentinel]).finally(() => clearTimeout(timer));
}

beforeEach(() => {
  vi.useRealTimers();
});

afterEach(async () => {
  vi.useRealTimers();
  for (const server of servers.splice(0)) {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

describe("Ollama connect timeout", () => {
  it("fails a stalled response-header wait with LLMTimeoutError", async () => {
    // Baseline behaviour: the header timer already covers this case.
    const srv = await startServer(() => {
      /* never respond */
    });
    const provider = new OllamaProvider({
      baseURL: srv.url,
      maxRetries: 0,
      timeout: 300,
    });

    const err = await within(
      provider.generate("p").catch((e: unknown) => e),
      3000,
      "header stall",
    );

    expect(errorName(err)).toBe("LLMTimeoutError");
    expect((err as { stage?: string }).stage).toBe("connect");
  });
});

describe("Ollama response-body idle timeout", () => {
  it("fails a stream that stalls after a partial response instead of hanging", async () => {
    // Headers arrive, one NDJSON line is written, then the server goes silent.
    // Before the fix the body read had no deadline and this never settled.
    const srv = await startServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      res.write('{"response":"partial","done":false}\n');
    });
    const provider = new OllamaProvider({
      baseURL: srv.url,
      maxRetries: 0,
      timeout: 300,
    });

    const err = await within(
      provider.generate("p").catch((e: unknown) => e),
      3000,
      "body stall",
    );

    expect(errorName(err)).toBe("LLMTimeoutError");
    expect((err as { stage?: string }).stage).toBe("response_body");
  });

  it("does not cut a slow but progressing stream", async () => {
    // Regression guard for the other direction: the idle timeout is per chunk,
    // so a generation longer than `timeout` overall must still succeed while
    // tokens keep arriving.
    const srv = await startServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      let i = 0;
      const tick = setInterval(() => {
        i++;
        if (i <= 6) {
          res.write(`{"response":"t${i}","done":false}\n`);
        } else {
          res.write(
            '{"response":"","done":true,"done_reason":"stop","eval_count":6}\n',
          );
          clearInterval(tick);
          res.end();
        }
      }, 100);
      res.on("close", () => clearInterval(tick));
    });
    const provider = new OllamaProvider({
      baseURL: srv.url,
      maxRetries: 0,
      timeout: 300,
    });

    const result = await within(
      provider.generateWithMeta("p"),
      5000,
      "slow stream",
    );

    expect(result.content).toBe("t1t2t3t4t5t6");
    expect(result.finishReason).toBe("complete");
  });
});

describe("Ollama cancellation of orphaned requests", () => {
  it("aborts the in-flight request when the caller's signal fires", async () => {
    const srv = await startServer(() => {
      /* hang: the request is only ever ended by the client */
    });
    // Generous provider timeout, so only the caller signal can end this quickly.
    const provider = new OllamaProvider({
      baseURL: srv.url,
      maxRetries: 0,
      timeout: 60_000,
    });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 150);

    const err = await within(
      provider
        .generate("p", { signal: controller.signal })
        .catch((e: unknown) => e),
      3000,
      "caller abort",
    );

    expect(errorName(err)).toBe("LLMAbortedError");
    // The socket must be closed on the server side too, not just forgotten by the client.
    await within(srv.closed, 3000, "server observed client disconnect");
  });

  it("does not start a request when the caller's signal is already aborted", async () => {
    let requests = 0;
    const srv = await startServer((_req, res) => {
      requests++;
      res.end();
    });
    const provider = new OllamaProvider({ baseURL: srv.url, maxRetries: 2 });
    const controller = new AbortController();
    controller.abort();

    const err = await provider
      .generate("p", { signal: controller.signal })
      .catch((e: unknown) => e);

    expect(errorName(err)).toBe("LLMAbortedError");
    expect(requests).toBe(0);
  });
});

describe("BaseAgent deadline cancels the provider call", () => {
  class ProbeAgent extends BaseAgent {
    readonly name = "Probe";
    readonly description = "fix-04 lifecycle probe";
    readonly inputSchema = {};
    readonly outputSchema = {};
    protected async process(_input: AgentInput) {
      const text = await this.llm!.generate("probe");
      return { text };
    }
  }

  it("aborts the signal it hands to the provider when the step deadline fires", async () => {
    vi.useFakeTimers();
    let seenSignal: AbortSignal | undefined;
    const llm: DeadlineAwareLLM = {
      requestBudgetMs: () => 1000,
      generate: (_prompt, options) => {
        seenSignal = options?.signal;
        return new Promise<string>(() => {
          /* never settles: a provider stuck on a dead request */
        });
      },
    };
    const agent = new ProbeAgent();
    agent.setLLM(llm);

    const pending = (
      agent as unknown as { llm: DeadlineAwareLLM }
    ).llm.generate("probe");
    const settled = pending.catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1000 + 5000);

    expect(await settled).toBeInstanceOf(AgentCallDeadlineError);
    expect(seenSignal).toBeDefined();
    // Before the fix the provider never received a signal, so nothing could cancel its request.
    expect(seenSignal?.aborted).toBe(true);
  });

  it("cancels a real trickling Ollama stream at the deadline, not just frees the step", async () => {
    // A stream that keeps sending a small chunk every 50 ms never trips the
    // per-chunk idle timeout, so only the agent deadline can end it. The step is
    // freed at the deadline; the orphaned request must be closed as well.
    const srv = await startServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      const tick = setInterval(
        () => res.write('{"response":"x","done":false}\n'),
        50,
      );
      res.on("close", () => clearInterval(tick));
    });
    const provider = new OllamaProvider({
      baseURL: srv.url,
      maxRetries: 0,
      timeout: 200,
    });
    const agent = new ProbeAgent();
    // The agent deadline is the provider budget (200 ms) plus the 5000 ms margin.
    // Generation goes straight to the real Ollama client.
    agent.setLLM({
      requestBudgetMs: (o) => provider.requestBudgetMs(o),
      generate: (prompt, options) => provider.generate(prompt, options),
    });

    const start = Date.now();
    const err = await within(
      (agent as unknown as { llm: DeadlineAwareLLM }).llm
        .generate("probe")
        .catch((e: unknown) => e),
      8000,
      "agent deadline",
    );

    expect(err).toBeInstanceOf(AgentCallDeadlineError);
    expect(Date.now() - start).toBeGreaterThanOrEqual(5000);
    // The step was freed at the deadline; the orphaned HTTP request must also be gone.
    await within(srv.closed, 3000, "server observed agent-driven disconnect");
  }, 15_000); // the agent deadline is 200 ms + 5000 ms margin, above vitest's 5 s default
});
