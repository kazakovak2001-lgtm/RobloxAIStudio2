import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthService } from "../../platform/auth/AuthService";
import { InMemoryStorageProvider } from "../../platform/storage/StorageProvider";
import type { ProjectAccessControl } from "../projects";
import { createPlatformRouter } from "../platform";

// Regression for the unauthenticated process-crash path: Express 4 does not
// forward a rejected async handler to errorHandler, and Node 22 exits on an
// unhandled rejection. A non-string email or password used to throw outside
// the handler's try block. Each case here must get a 400 response, and no
// unhandled rejection may escape.

const access: ProjectAccessControl = {
  getRequestUserId: () => "request-user",
  requireAuthenticatedUser: () => "request-user",
  requireProjectAccess: () => true,
};

let server: ReturnType<express.Application["listen"]> | null = null;
let baseUrl = "";
const unhandled: unknown[] = [];
const captureUnhandled = (reason: unknown) => {
  unhandled.push(reason);
};

beforeEach(async () => {
  unhandled.length = 0;
  process.on("unhandledRejection", captureUnhandled);
  const storage = new InMemoryStorageProvider();
  const app = express();
  app.use(express.json());
  app.use(
    "/platform",
    createPlatformRouter({
      storage,
      access,
      auth: new AuthService(storage),
    }),
  );
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}/platform`;
});

afterEach(async () => {
  process.off("unhandledRejection", captureUnhandled);
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  server = null;
});

async function post(path: string, body: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(2000),
  });
  return { status: response.status, body: await response.json() };
}

describe("platform auth endpoints with non-string input", () => {
  const registerCases: Array<[string, Record<string, unknown>]> = [
    ["numeric email", { email: 1, password: "x", displayName: "d" }],
    ["object email", { email: {}, password: "x", displayName: "d" }],
    ["array email", { email: ["a@b.c"], password: "x", displayName: "d" }],
    ["numeric password", { email: "a@b.c", password: 1, displayName: "d" }],
    ["numeric displayName", { email: "a@b.c", password: "x", displayName: 1 }],
  ];

  for (const [label, body] of registerCases) {
    it(`register refuses ${label} with 400 and no process-level rejection`, async () => {
      const { status, body: response } = await post("/auth/register", body);
      expect(status).toBe(400);
      expect(response.success).toBe(false);
      expect(unhandled).toEqual([]);
    });
  }

  const loginCases: Array<[string, Record<string, unknown>]> = [
    ["numeric email", { email: 1, password: "x" }],
    ["object email", { email: {}, password: "x" }],
    ["numeric password", { email: "a@b.c", password: 1 }],
  ];

  for (const [label, body] of loginCases) {
    it(`login refuses ${label} with 400 and no process-level rejection`, async () => {
      const { status, body: response } = await post("/auth/login", body);
      expect(status).toBe(400);
      expect(response.success).toBe(false);
      expect(unhandled).toEqual([]);
    });
  }

  it("login keeps the 401 for a well-formed unknown account", async () => {
    const { status, body: response } = await post("/auth/login", {
      email: "nobody@example.test",
      password: "x",
    });
    expect(status).toBe(401);
    expect(response.success).toBe(false);
    expect(unhandled).toEqual([]);
  });
});
