import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import { describe, expect, it } from "vitest";
import { UserRepository } from "../../platform/users";
import {
  DurableStorageError,
  InMemoryStorageProvider,
  type DurableMutation,
  type DurableMutationResult,
} from "../../platform/storage/StorageProvider";
import type { ProjectAccessControl } from "../projects";
import { createPlatformRouter } from "../platform";
import { AuthService } from "../../platform/auth/AuthService";
import { configureApiKeyStore } from "../../common/middleware/security";

class ControlledMutationStorage extends InMemoryStorageProvider {
  rejectSet = false;

  override async applyDurableBatch(
    mutations: readonly DurableMutation[],
  ): Promise<readonly DurableMutationResult[]> {
    if (this.rejectSet) {
      throw new DurableStorageError("injected set rejection", "transaction");
    }
    return super.applyDurableBatch(mutations);
  }

  override async setDurable<T>(
    collection: string,
    id: string,
    data: T,
  ): Promise<void> {
    if (this.rejectSet) {
      throw new DurableStorageError("injected set rejection", "set");
    }
    return super.setDurable(collection, id, data);
  }
}

function access(userId: string): ProjectAccessControl {
  return {
    getRequestUserId: () => userId,
    requireAuthenticatedUser: () => userId,
    requireProjectAccess: () => true,
  };
}

async function withServer<T>(
  storage: ControlledMutationStorage,
  userId: string,
  callback: (baseUrl: string) => Promise<T>,
  auth?: AuthService,
): Promise<T> {
  // Configure API key store with the same storage provider
  configureApiKeyStore(storage);

  const app = express();
  app.use(express.json());
  app.use(
    "/platform",
    createPlatformRouter({ storage, access: access(userId), auth }),
  );
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;

  try {
    return await callback(`http://127.0.0.1:${port}/platform`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

async function mutation<T = Record<string, unknown>>(
  url: string,
  method: "POST" | "PATCH" | "DELETE" | "GET",
  body?: Record<string, unknown>,
): Promise<{ status: number; body: T }> {
  const response = await fetch(url, {
    method,
    headers: { "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return {
    status: response.status,
    body: (await response.json()) as T,
  };
}

describe("platform user durable HTTP acknowledgement", () => {
  it("returns 503 and exposes no user when create persistence is rejected", async () => {
    const storage = new ControlledMutationStorage();
    storage.rejectSet = true;

    await withServer(storage, "owner", async (baseUrl) => {
      const result = await mutation(`${baseUrl}/users`, "POST", {
        email: "rejected@example.com",
        displayName: "Rejected",
      });

      expect(result).toMatchObject({
        status: 503,
        body: {
          success: false,
          error: "Durable storage is temporarily unavailable",
        },
      });
      expect(storage.count("users")).toBe(0);
    });
  });

  it("makes an acknowledged user create immediately readable", async () => {
    const storage = new ControlledMutationStorage();

    await withServer(storage, "owner", async (baseUrl) => {
      const result = await mutation(`${baseUrl}/users`, "POST", {
        email: "committed@example.com",
        displayName: "Committed",
      });

      expect(result.status).toBe(200);
      const user = result.body.data as { id: string; email: string };
      expect(storage.get("users", user.id)).toMatchObject({
        id: user.id,
        email: "committed@example.com",
      });
    });
  });

  it("returns 503 and retains the exact previous user after update rejection", async () => {
    const storage = new ControlledMutationStorage();
    const users = new UserRepository(storage);
    const user = await users.createDurable({
      email: "before@example.com",
      displayName: "Before",
    });
    storage.rejectSet = true;

    await withServer(storage, user.id, async (baseUrl) => {
      const result = await mutation(`${baseUrl}/users/${user.id}`, "PATCH", {
        email: "after@example.com",
        displayName: "After",
      });

      expect(result).toMatchObject({
        status: 503,
        body: {
          success: false,
          error: "Durable storage is temporarily unavailable",
        },
      });
      expect(users.getById(user.id)).toEqual(user);
    });
  });

  it("requires confirmation code for user deletion", async () => {
    const storage = new ControlledMutationStorage();
    const users = new UserRepository(storage);
    const user = await users.createDurable({
      email: "todelete@example.com",
      displayName: "ToDelete",
    });

    await withServer(storage, user.id, async (baseUrl) => {
      // Test without confirmation code
      const result1 = await mutation<{ success: boolean; error: string }>(
        `${baseUrl}/users/${user.id}`,
        "DELETE",
        {},
      );
      expect(result1.status).toBe(400);
      expect(result1.body.error).toBe(
        "Confirmation code required for account deletion",
      );

      // Test with wrong confirmation code
      const result2 = await mutation<{ success: boolean; error: string }>(
        `${baseUrl}/users/${user.id}`,
        "DELETE",
        { confirmationCode: "wrong-code" },
      );
      expect(result2.status).toBe(400);
      expect(result2.body.error).toContain("Invalid confirmation code");

      // Verify user still exists
      expect(users.getById(user.id)).not.toBeNull();
    });
  });

  it("deletes user with valid confirmation code", async () => {
    const storage = new ControlledMutationStorage();
    const users = new UserRepository(storage);
    const user = await users.createDurable({
      email: "deleteme@example.com",
      displayName: "DeleteMe",
    });

    const auth = new AuthService(storage);
    await auth.registerDurable(
      "deleteme@example.com",
      "correct horse battery",
      user.id,
    );

    await withServer(
      storage,
      user.id,
      async (baseUrl) => {
        const result = await mutation<{
          success: boolean;
          data: { deleted: boolean; apiKeysRevoked: number };
        }>(`${baseUrl}/users/${user.id}`, "DELETE", {
          confirmationCode: "DELETE-MY-ACCOUNT",
          password: "correct horse battery",
        });

        expect(result.status).toBe(200);
        expect(result.body.success).toBe(true);
        expect(result.body.data.deleted).toBe(true);
        expect(result.body.data.apiKeysRevoked).toBe(0);

        // Verify user is deleted
        expect(users.getById(user.id)).toBeNull();
      },
      auth,
    );
  });
});
