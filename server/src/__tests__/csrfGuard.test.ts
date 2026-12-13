import { createServer, type Server } from "node:http";
import cookieParser from "cookie-parser";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createCsrfGuard,
  getCsrfWouldRejectCount,
  resetCsrfWouldRejectCount,
  resolveCsrfGuardMode,
} from "../common/middleware/csrfGuard";

const ALLOWED = "https://app.example.com";
const FOREIGN = "https://evil.example.net";
const SESSION_COOKIE = "roblox_ai_token=session-token";
const REFRESH_COOKIE = "roblox_ai_refresh=refresh-token";

const production = (mode?: string): NodeJS.ProcessEnv => ({
  NODE_ENV: "production",
  FRONTEND_URL: ALLOWED,
  ...(mode ? { CSRF_GUARD_MODE: mode } : {}),
});

const servers: Server[] = [];
let sideEffects = 0;

async function start(env: NodeJS.ProcessEnv): Promise<string> {
  const app = express();
  app.use(cookieParser());
  app.use(createCsrfGuard(env));
  app.all("/mutate", (_req, res) => {
    sideEffects += 1;
    res.json({ ok: true });
  });
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no address");
  return `http://127.0.0.1:${address.port}`;
}

async function send(
  base: string,
  method: string,
  headers: Record<string, string>,
): Promise<number> {
  const response = await fetch(`${base}/mutate`, {
    method,
    headers,
    body: method === "GET" ? undefined : "{}",
  });
  return response.status;
}

beforeEach(() => {
  sideEffects = 0;
  resetCsrfWouldRejectCount();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    servers
      .splice(0)
      .map(
        (server) =>
          new Promise<void>((resolve) => server.close(() => resolve())),
      ),
  );
});

describe("CSRF-GUARD-1 in enforce mode", () => {
  it("lets a cookie-authenticated unsafe request from the frontend origin through", async () => {
    const base = await start(production("enforce"));
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const status = await send(base, method, {
        cookie: SESSION_COOKIE,
        origin: ALLOWED,
      });
      expect(status, method).toBe(200);
    }
    expect(sideEffects).toBe(4);
  });

  it("refuses a foreign origin on every unsafe method before the handler runs", async () => {
    const base = await start(production("enforce"));
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const status = await send(base, method, {
        cookie: SESSION_COOKIE,
        origin: FOREIGN,
      });
      expect(status, method).toBe(403);
    }
    expect(sideEffects).toBe(0);
  });

  it("refuses the opaque origin that sandboxed frames and redirects send", async () => {
    const base = await start(production("enforce"));
    const status = await send(base, "POST", {
      cookie: SESSION_COOKIE,
      origin: "null",
    });
    expect(status).toBe(403);
    expect(sideEffects).toBe(0);
  });

  it("treats a refresh cookie alone as ambient authority", async () => {
    const base = await start(production("enforce"));
    expect(
      await send(base, "POST", { cookie: REFRESH_COOKIE, origin: FOREIGN }),
    ).toBe(403);
    expect(
      await send(base, "POST", { cookie: REFRESH_COOKIE, origin: ALLOWED }),
    ).toBe(200);
  });

  it("uses Fetch Metadata when there is no Origin", async () => {
    const base = await start(production("enforce"));
    const cases: Array<[Record<string, string>, number]> = [
      [{ "sec-fetch-site": "same-origin" }, 200],
      [{ "sec-fetch-site": "none" }, 200],
      [{ "sec-fetch-site": "cross-site" }, 403],
      [{ "sec-fetch-site": "same-site" }, 403],
      [{}, 403],
    ];
    for (const [extra, expected] of cases) {
      const status = await send(base, "POST", {
        cookie: SESSION_COOKIE,
        ...extra,
      });
      expect(status, JSON.stringify(extra)).toBe(expected);
    }
  });

  it("does not touch requests that carry no ambient authority", async () => {
    const base = await start(production("enforce"));
    // No auth cookie: nothing for a cross-site request to ride on.
    expect(await send(base, "POST", { origin: FOREIGN })).toBe(200);
    // API key traffic (Studio plugin, server to server) has no Origin.
    expect(await send(base, "POST", { "x-api-key": "key" })).toBe(200);
    // An explicit bearer credential is not ambient either.
    expect(
      await send(base, "POST", {
        authorization: "Bearer token",
        cookie: SESSION_COOKIE,
        origin: FOREIGN,
      }),
    ).toBe(200);
  });

  it("never blocks safe methods", async () => {
    const base = await start(production("enforce"));
    expect(
      await send(base, "GET", { cookie: SESSION_COOKIE, origin: FOREIGN }),
    ).toBe(200);
  });

  it("is skipped in development and test runtimes, like the CORS policy", async () => {
    for (const NODE_ENV of ["development", "test"]) {
      const base = await start({
        NODE_ENV,
        FRONTEND_URL: ALLOWED,
        CSRF_GUARD_MODE: "enforce",
      });
      expect(
        await send(base, "POST", { cookie: SESSION_COOKIE, origin: FOREIGN }),
        NODE_ENV,
      ).toBe(200);
    }
  });
});

describe("CSRF-GUARD-1 modes", () => {
  it("defaults to log: lets the request through and counts it", async () => {
    const base = await start(production());
    const status = await send(base, "POST", {
      cookie: SESSION_COOKIE,
      origin: FOREIGN,
    });
    expect(status).toBe(200);
    expect(sideEffects).toBe(1);
    expect(getCsrfWouldRejectCount()).toBe(1);
  });

  it("does not write anything taken from the request to the log", async () => {
    const warn = vi.mocked(console.warn);
    const base = await start(production("log"));
    await send(base, "POST", { cookie: SESSION_COOKIE, origin: FOREIGN });
    const written = warn.mock.calls.flat().join(" ");
    expect(written).toContain("[csrf-guard]");
    expect(written).not.toContain(FOREIGN);
    expect(written).not.toContain("session-token");
  });

  it("does nothing in off mode", async () => {
    const base = await start(production("off"));
    expect(
      await send(base, "POST", { cookie: SESSION_COOKIE, origin: FOREIGN }),
    ).toBe(200);
    expect(getCsrfWouldRejectCount()).toBe(0);
  });

  it("treats an unrecognised mode as an error, not as report-only", () => {
    expect(() => resolveCsrfGuardMode({ CSRF_GUARD_MODE: "enforced" })).toThrow(
      /CSRF_GUARD_MODE/,
    );
    expect(() => createCsrfGuard(production("enforced"))).toThrow(
      /CSRF_GUARD_MODE/,
    );
    expect(resolveCsrfGuardMode({})).toBe("log");
    expect(resolveCsrfGuardMode({ CSRF_GUARD_MODE: " enforce " })).toBe(
      "enforce",
    );
  });
});
