import { createServer, type Server } from "node:http";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { authMiddleware } from "../common/middleware/security";
import { AuthService } from "../platform/auth/AuthService";
import {
  InMemoryStorageProvider,
  type DurableMutation,
} from "../platform/storage/StorageProvider";
import { UserRepository } from "../platform/users";
import { createPlatformRouter } from "../routes/platform";
import { createProjectRuntime } from "../routes/projects";

const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map(
        (server) =>
          new Promise<void>((resolve) => server.close(() => resolve())),
      ),
  );
});

async function listen(app: express.Express): Promise<string> {
  const server = createServer(app);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("missing address");
  return `http://127.0.0.1:${address.port}`;
}

/**
 * Registers a user and returns its session token.
 *
 * TEST-EVIDENCE-1. This used to register and then log in, which paid for two
 * cost-12 bcrypt operations per identity, and with two identities that was four
 * before a single request was made. `prepareRegistration` already returns the
 * session for the registration it prepares, so one hash is enough. It is also
 * the same path the production register route uses, so the fixture is closer to
 * real behaviour than the register-then-login pair was.
 */
async function tokenFor(
  auth: AuthService,
  storage: InMemoryStorageProvider,
  email: string,
  userId: string,
): Promise<string> {
  const prepared = await auth.prepareRegistration(email, "password123", userId);
  await storage.applyDurableBatch(prepared.mutations);
  return prepared.loginResult.token!;
}

/** tokenFor only writes credentials; give the account a real user record. */
async function seedUser(
  storage: InMemoryStorageProvider,
  id: string,
  email: string,
): Promise<void> {
  const created = await new UserRepository(storage).createDurable({
    email,
    displayName: id,
  });
  await storage.applyDurableBatch([
    {
      operation: "set",
      collection: "users",
      id,
      data: { ...created, id },
    },
  ]);
}

function platformApp(
  storage: InMemoryStorageProvider,
  auth: AuthService,
  runtime: ReturnType<typeof createProjectRuntime>,
): express.Express {
  const app = express();
  app.use(express.json());
  app.use(
    "/api/platform",
    createPlatformRouter({ storage, access: runtime.access, auth }),
  );
  return app;
}

describe("SECURITY-2G-E initial authorization domains", () => {
  it("allows only the declared public system and auth paths without credentials", async () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    const allowed = [
      ["GET", "/health"],
      ["GET", "/"],
      ["POST", "/api/platform/auth/login"],
      ["POST", "/api/platform/auth/register"],
      ["POST", "/api/platform/auth/refresh"],
      ["POST", "/api/platform/auth/logout"],
      ["POST", "/api/platform/auth/forgot-password"],
    ] as const;

    try {
      for (const [method, path] of allowed) {
        let passed = false;
        await authMiddleware(
          { method, path, headers: {} } as never,
          {
            status: () => ({ json: () => undefined }),
          } as never,
          () => {
            passed = true;
          },
        );
        expect(passed, `${method} ${path}`).toBe(true);
      }

      let protectedPassed = false;
      let protectedStatus = 0;
      await authMiddleware(
        { method: "GET", path: "/api/platform/auth/me", headers: {} } as never,
        {
          status: (status: number) => {
            protectedStatus = status;
            return { json: () => undefined };
          },
        } as never,
        () => {
          protectedPassed = true;
        },
      );
      expect(protectedPassed).toBe(false);
      expect(protectedStatus).toBe(401);

      for (const protectedPath of [
        "/api/system/status",
        "/api/system/agents",
      ]) {
        let passed = false;
        let status = 0;
        await authMiddleware(
          { method: "GET", path: protectedPath, headers: {} } as never,
          {
            status: (value: number) => {
              status = value;
              return { json: () => undefined };
            },
          } as never,
          () => {
            passed = true;
          },
        );
        expect(passed, protectedPath).toBe(false);
        expect(status, protectedPath).toBe(401);
      }
    } finally {
      process.env.NODE_ENV = previous;
    }
  });

  it("enforces user-self access for profile, preferences, and limits", async () => {
    const storage = new InMemoryStorageProvider();
    const auth = new AuthService(storage);
    const runtime = createProjectRuntime(storage, auth);
    const ownerToken = await tokenFor(
      auth,
      storage,
      "owner@example.com",
      "owner",
    );
    const otherToken = await tokenFor(
      auth,
      storage,
      "other@example.com",
      "other",
    );
    const app = express();
    app.use(express.json());
    app.use(
      "/api/platform",
      createPlatformRouter({ storage, access: runtime.access, auth }),
    );
    const base = await listen(app);

    const cases = [
      ["GET", "/users/owner"],
      ["PATCH", "/users/owner"],
      ["GET", "/users/owner/preferences"],
      ["PUT", "/users/owner/preferences"],
      ["GET", "/users/owner/limits"],
      // Owner body "{}" carries no confirmation code, so the owner request is
      // refused with 400 after the self check and deletes nothing.
      ["DELETE", "/users/owner"],
    ] as const;

    for (const [method, path] of cases) {
      const owner = await fetch(`${base}/api/platform${path}`, {
        method,
        headers: {
          authorization: `Bearer ${ownerToken}`,
          "content-type": "application/json",
        },
        body: method === "GET" ? undefined : "{}",
      });
      expect(owner.status, `${method} ${path} owner`).not.toBe(401);
      expect(owner.status, `${method} ${path} owner`).not.toBe(403);

      const foreign = await fetch(`${base}/api/platform${path}`, {
        method,
        headers: {
          authorization: `Bearer ${otherToken}`,
          "content-type": "application/json",
        },
        body: method === "GET" ? undefined : "{}",
      });
      expect(foreign.status, `${method} ${path} foreign`).toBe(403);
    }
  });

  it("refuses a foreign account deletion even with a valid confirmation code", async () => {
    const storage = new InMemoryStorageProvider();
    const auth = new AuthService(storage);
    const runtime = createProjectRuntime(storage, auth);
    const ownerToken = await tokenFor(
      auth,
      storage,
      "owner@example.com",
      "owner",
    );
    const otherToken = await tokenFor(
      auth,
      storage,
      "other@example.com",
      "other",
    );
    const app = express();
    app.use(express.json());
    app.use(
      "/api/platform",
      createPlatformRouter({ storage, access: runtime.access, auth }),
    );
    const base = await listen(app);

    // tokenFor only writes credentials; give the victim a real user record so
    // "still exists" below is a statement about the account, not a 404.
    const seeded = await new UserRepository(storage).createDurable({
      email: "owner@example.com",
      displayName: "Owner",
    });
    await storage.applyDurableBatch([
      {
        operation: "set",
        collection: "users",
        id: "owner",
        data: { ...seeded, id: "owner" },
      },
    ]);

    const foreign = await fetch(`${base}/api/platform/users/owner`, {
      method: "DELETE",
      headers: {
        authorization: `Bearer ${otherToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        confirmationCode: "DELETE-MY-ACCOUNT",
        password: "password123",
      }),
    });
    expect(foreign.status).toBe(403);

    const unauthenticated = await fetch(`${base}/api/platform/users/owner`, {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        confirmationCode: "DELETE-MY-ACCOUNT",
        password: "password123",
      }),
    });
    expect(unauthenticated.status).toBe(401);

    // The victim account must still exist after both refused attempts.
    const survivor = await fetch(`${base}/api/platform/users/owner`, {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    expect(survivor.status).toBe(200);
    expect(storage.get("users", "owner")).not.toBeNull();
  });
  it("removes credentials, sessions and role with the account, and audits it", async () => {
    const storage = new InMemoryStorageProvider();
    const auth = new AuthService(storage);
    const runtime = createProjectRuntime(storage, auth);
    const ownerToken = await tokenFor(
      auth,
      storage,
      "owner@example.com",
      "owner",
    );
    await seedUser(storage, "owner", "owner@example.com");
    const base = await listen(platformApp(storage, auth, runtime));

    const deleted = await fetch(`${base}/api/platform/users/owner`, {
      method: "DELETE",
      headers: {
        authorization: `Bearer ${ownerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        confirmationCode: "DELETE-MY-ACCOUNT",
        password: "password123",
      }),
    });
    expect(deleted.status).toBe(200);

    // The token that authorised the deletion must not outlive the account.
    expect(await auth.validateToken(ownerToken)).toBeNull();
    const login = await auth.loginDurable(
      "owner@example.com",
      "password123",
      "owner",
    );
    expect(login.success).toBe(false);
    expect(storage.get("users", "owner")).toBeNull();
    expect(storage.list("auth_credentials")).toHaveLength(0);
    expect(storage.list("auth_sessions")).toHaveLength(0);
    expect(storage.list("auth_refresh_credentials")).toHaveLength(0);

    const audit = storage.list<{ event_type: string; user_id: string }>(
      "audit_logs",
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      event_type: "user.deleted",
      user_id: "owner",
    });
  });

  it("does not touch another user's credentials or sessions when deleting an account", async () => {
    const storage = new InMemoryStorageProvider();
    const auth = new AuthService(storage);
    const runtime = createProjectRuntime(storage, auth);
    const ownerToken = await tokenFor(
      auth,
      storage,
      "owner@example.com",
      "owner",
    );
    const otherToken = await tokenFor(
      auth,
      storage,
      "other@example.com",
      "other",
    );
    await seedUser(storage, "owner", "owner@example.com");
    await seedUser(storage, "other", "other@example.com");
    const base = await listen(platformApp(storage, auth, runtime));

    const deleted = await fetch(`${base}/api/platform/users/owner`, {
      method: "DELETE",
      headers: {
        authorization: `Bearer ${ownerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        confirmationCode: "DELETE-MY-ACCOUNT",
        password: "password123",
      }),
    });
    expect(deleted.status).toBe(200);

    expect(await auth.validateToken(otherToken)).not.toBeNull();
    expect(storage.get("users", "other")).not.toBeNull();
    expect(storage.list("auth_credentials")).toHaveLength(1);
  });

  it("leaves the account, its login and its session intact when the batch fails", async () => {
    class FailingAuditStorage extends InMemoryStorageProvider {
      override async applyDurableBatch(mutations: readonly DurableMutation[]) {
        if (mutations.some((m) => m.collection === "audit_logs")) {
          throw new Error("simulated durable failure");
        }
        return super.applyDurableBatch(mutations);
      }
    }
    const storage = new FailingAuditStorage();
    const auth = new AuthService(storage);
    const runtime = createProjectRuntime(storage, auth);
    const ownerToken = await tokenFor(
      auth,
      storage,
      "owner@example.com",
      "owner",
    );
    await seedUser(storage, "owner", "owner@example.com");
    const base = await listen(platformApp(storage, auth, runtime));

    const failed = await fetch(`${base}/api/platform/users/owner`, {
      method: "DELETE",
      headers: {
        authorization: `Bearer ${ownerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        confirmationCode: "DELETE-MY-ACCOUNT",
        password: "password123",
      }),
    });
    expect(failed.status).toBeGreaterThanOrEqual(500);

    expect(storage.get("users", "owner")).not.toBeNull();
    expect(storage.list("auth_credentials")).toHaveLength(1);
    expect(await auth.validateToken(ownerToken)).not.toBeNull();
    expect(storage.list("audit_logs")).toHaveLength(0);
  });
  describe("account deletion re-authentication", () => {
    async function setup() {
      const storage = new InMemoryStorageProvider();
      const auth = new AuthService(storage);
      const runtime = createProjectRuntime(storage, auth);
      const ownerToken = await tokenFor(
        auth,
        storage,
        "owner@example.com",
        "owner",
      );
      await tokenFor(auth, storage, "other@example.com", "other");
      await seedUser(storage, "owner", "owner@example.com");
      await seedUser(storage, "other", "other@example.com");
      const base = await listen(platformApp(storage, auth, runtime));
      const remove = (password?: unknown) =>
        fetch(`${base}/api/platform/users/owner`, {
          method: "DELETE",
          headers: {
            authorization: `Bearer ${ownerToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            confirmationCode: "DELETE-MY-ACCOUNT",
            ...(password !== undefined ? { password } : {}),
          }),
        });
      return { storage, auth, ownerToken, remove };
    }

    it("refuses a session without the password and deletes nothing", async () => {
      const { storage, auth, ownerToken, remove } = await setup();
      expect((await remove()).status).toBe(400);
      expect((await remove("")).status).toBe(400);
      expect((await remove(12345)).status).toBe(400);
      expect(storage.get("users", "owner")).not.toBeNull();
      expect(await auth.validateToken(ownerToken)).not.toBeNull();
    });

    it("refuses a wrong password, another user's password, and records the refusal", async () => {
      const { storage, auth, ownerToken, remove } = await setup();
      const wrong = await remove("not the password");
      expect(wrong.status).toBe(403);
      expect(((await wrong.json()) as { error: string }).error).toBe(
        "Invalid credentials",
      );
      // The other account's password is valid for that account, not this one.
      await auth.registerDurable(
        "third@example.com",
        "other-secret-1",
        "third",
      );
      expect((await remove("other-secret-1")).status).toBe(403);

      expect(storage.get("users", "owner")).not.toBeNull();
      expect(await auth.validateToken(ownerToken)).not.toBeNull();
      const refusals = storage.list<{ event_type: string; user_id: string }>(
        "audit_logs",
      );
      expect(refusals).toHaveLength(2);
      for (const entry of refusals) {
        expect(entry).toMatchObject({
          event_type: "user.deletion_refused",
          user_id: "owner",
        });
        expect(JSON.stringify(entry)).not.toContain("not the password");
      }
      expect(
        storage
          .list("audit_logs")
          .some(
            (e) => (e as { event_type: string }).event_type === "user.deleted",
          ),
      ).toBe(false);
    });

    it("fails closed for a legacy hash until the next sign-in upgrades it", async () => {
      const storage = new InMemoryStorageProvider();
      const auth = new AuthService(storage);
      await storage.applyDurableBatch([
        {
          operation: "set",
          collection: "auth_credentials",
          id: "legacy@example.com",
          data: {
            email: "legacy@example.com",
            userId: "legacy",
            // sha256("old-secret"), the scheme this account was created with.
            passwordHash:
              "5d865deae06fbd34fe9ce848f3e5fc4368f2f612b18aef47f29f2164563a0140",
          },
        },
      ]);
      expect(await auth.verifyPasswordForUser("legacy", "old-secret")).toBe(
        false,
      );
      const login = await auth.loginDurable(
        "legacy@example.com",
        "old-secret",
        "legacy",
      );
      expect(login.success).toBe(true);
      expect(await auth.verifyPasswordForUser("legacy", "old-secret")).toBe(
        true,
      );
      expect(await auth.verifyPasswordForUser("legacy", "wrong")).toBe(false);
      expect(await auth.verifyPasswordForUser("nobody", "old-secret")).toBe(
        false,
      );
    }, 30_000);

    it("deletes with the right password and leaves the other user alone", async () => {
      const { storage, remove } = await setup();
      expect((await remove("password123")).status).toBe(200);
      expect(storage.get("users", "owner")).toBeNull();
      expect(storage.get("users", "other")).not.toBeNull();
    });

    it("stops guessing: after five failures even the right password is throttled", async () => {
      const { storage, remove } = await setup();
      for (let attempt = 0; attempt < 5; attempt += 1) {
        expect((await remove(`guess-${attempt}`)).status).toBe(403);
      }
      expect((await remove("password123")).status).toBe(429);
      expect(storage.get("users", "owner")).not.toBeNull();
      // Five bcrypt comparisons at cost 12 exceed the default 5 s test timeout.
    }, 30_000);
  });
});
