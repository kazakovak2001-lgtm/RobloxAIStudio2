import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthService } from "../../platform/auth/AuthService";
import { InMemoryStorageProvider } from "../../platform/storage/StorageProvider";
import type { ProjectAccessControl } from "../projects";
import { createPlatformRouter } from "../platform";

const access: ProjectAccessControl = {
  getRequestUserId: () => "test-user-id",
  requireAuthenticatedUser: () => "test-user-id",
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

  // Mount platform router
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
  baseUrl = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  process.off("unhandledRejection", captureUnhandled);
  await new Promise<void>((resolve) => server?.close(() => resolve()));
  server = null;
});

async function del(path: string, body: unknown) {
  const response = await fetch(`${baseUrl}${path}`, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(2000),
  });
  return { status: response.status, body: await response.json() };
}

describe("Account Deletion", () => {
  describe("DELETE /platform/users/:id", () => {
    it("rejects without confirmation code", async () => {
      const { status, body } = await del("/platform/users/test-user-id", {});
      expect(status).toBe(400);
      expect(body.success).toBe(false);
      expect(body.error).toContain("Confirmation code required");
    });

    it("rejects with invalid confirmation code", async () => {
      const { status, body } = await del("/platform/users/test-user-id", {
        confirmationCode: "WRONG",
      });
      expect(status).toBe(400);
      expect(body.success).toBe(false);
      expect(body.error).toContain("Invalid confirmation code");
    });

    it("requires the current password", async () => {
      const { status, body } = await del("/platform/users/test-user-id", {
        confirmationCode: "DELETE-MY-ACCOUNT",
      });
      expect(status).toBe(400);
      expect(body.success).toBe(false);
      expect(body.error).toContain("Current password required");
    });

    it("refuses a password for an account that has no credentials, without saying so", async () => {
      const { status, body } = await del("/platform/users/test-user-id", {
        confirmationCode: "DELETE-MY-ACCOUNT",
        password: "anything",
      });
      expect(status).toBe(403);
      expect(body.success).toBe(false);
      expect(body.error).toBe("Invalid credentials");
    });
  });
});
