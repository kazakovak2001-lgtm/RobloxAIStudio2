/**
 * Platform API — User management, versioning, and agent registry.
 */

import { Router, type Request, type Response } from "express";
import { randomBytes } from "node:crypto";
import { UserRepository } from "../platform/users";
import type { AuthService } from "../platform/auth/AuthService";
import { authService } from "../platform/auth/authServiceInstance";
import {
  DurableStorageConflictError,
  DurableStorageError,
  type StorageProvider,
} from "../platform/storage/StorageProvider";
import { VersionHistoryRepository } from "../platform/versioning";
import { AgentRegistryService } from "../platform/registry";
import {
  setAuthCookies,
  clearAuthCookies,
  getTokenFromCookies,
  getRefreshTokenFromCookies,
} from "../common/middleware/cookies";
import type { ProjectAccessControl } from "./projects";
import {
  createAccountDeletionRateLimiter,
  loginRateLimiter,
  requireApiKeyCapability,
  getApiKeyStore,
} from "../common/middleware/security";
import type { RedactedApiKey } from "../platform/security/ApiKeyStore";
import { isDevelopmentRuntime } from "../common/runtime/runtimeEnvironment";

interface UserPreferences {
  appearance: "dark" | "system";
  notifications: {
    product: boolean;
    generation: boolean;
    marketing: boolean;
  };
}

export interface PlatformRouterDependencies {
  storage: StorageProvider;
  access: ProjectAccessControl;
  auth?: AuthService;
}

export function createPlatformRouter({
  storage,
  access,
  auth: providedAuth,
}: PlatformRouterDependencies): Router {
  const router = Router();
  // One limiter per router, so its counters belong to this router instance.
  const deletionRateLimiter = createAccountDeletionRateLimiter();
  const users = new UserRepository(storage);
  const auth = providedAuth ?? authService;
  const versions = new VersionHistoryRepository();
  const registry = new AgentRegistryService();
  const preferences = new Map<string, UserPreferences>();
  const platformOperatorUserIds = new Set(
    (process.env.PLATFORM_OPERATOR_USER_IDS ?? "")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean),
  );
  const requirePlatformOperator = async (
    req: Request,
    res: Response,
  ): Promise<boolean> => {
    if (isDevelopmentRuntime()) return true;
    const userId = await access.requireAuthenticatedUser(req, res);
    if (!userId) return false;
    if (!platformOperatorUserIds.has(userId)) {
      res.status(403).json({
        success: false,
        error: "Platform operator access required",
      });
      return false;
    }
    return true;
  };
  const requireSelf = async (
    req: Request,
    res: Response,
    userId: string,
  ): Promise<boolean> => {
    const requestUserId = await access.requireAuthenticatedUser(req, res);
    if (!requestUserId) return false;
    if (requestUserId && requestUserId !== userId) {
      res.status(403).json({ success: false, error: "Access denied" });
      return false;
    }
    return true;
  };

  // ─── Auth ─────────────────────────────────────────────────

  router.post("/auth/register", async (req, res) => {
    // Express 4 does not forward a rejected async handler to errorHandler, so
    // every throw below must be contained here. Non-string input is refused
    // before any string method runs on it.
    const { email, password, displayName } = req.body ?? {};
    if (!email || !password || !displayName) {
      res.status(400).json({
        success: false,
        error: "email, password, and displayName required",
      });
      return;
    }
    if (
      typeof email !== "string" ||
      typeof password !== "string" ||
      typeof displayName !== "string"
    ) {
      res.status(400).json({
        success: false,
        error: "email, password, and displayName must be strings",
      });
      return;
    }

    let normalizedEmail: string | null = null;
    try {
      const preparedUser = users.prepareCreate({ email, displayName });
      const preparedAuth = await auth.prepareRegistration(
        preparedUser.user.email,
        password,
        preparedUser.user.id,
      );
      normalizedEmail = preparedAuth.normalizedEmail;
      if (users.getByEmail(preparedAuth.normalizedEmail)) {
        res
          .status(409)
          .json({ success: false, error: "Email already registered" });
        return;
      }

      await storage.applyDurableBatch([
        preparedUser.mutation,
        ...preparedAuth.mutations,
      ]);
      setAuthCookies(
        res,
        preparedAuth.loginResult.token!,
        preparedAuth.loginResult.refreshToken!,
      );
      res.json({
        success: true,
        data: {
          user: preparedUser.user,
        },
      });
    } catch (error) {
      if (
        error instanceof DurableStorageConflictError &&
        error.collection === "auth_credentials" &&
        error.id === normalizedEmail
      ) {
        res
          .status(409)
          .json({ success: false, error: "Email already registered" });
        return;
      }
      handlePlatformMutationError(error, res);
    }
  });

  router.post("/auth/login", loginRateLimiter, async (req, res) => {
    const { email, password } = req.body ?? {};
    if (!email || !password) {
      res
        .status(400)
        .json({ success: false, error: "email and password required" });
      return;
    }
    if (typeof email !== "string" || typeof password !== "string") {
      res
        .status(400)
        .json({ success: false, error: "email and password must be strings" });
      return;
    }

    try {
      const user = users.getByEmail(email);
      if (!user) {
        res.status(401).json({ success: false, error: "Invalid credentials" });
        return;
      }

      const result = await auth.loginDurable(email, password, user.id);
      if (!result.success) {
        res.status(401).json({ success: false, error: result.error });
        return;
      }
      setAuthCookies(res, result.token!, result.refreshToken!);
      res.json({
        success: true,
        data: {
          user,
          role: result.role,
        },
      });
    } catch (error) {
      handlePlatformMutationError(error, res);
    }
  });

  router.post("/auth/logout", async (req, res) => {
    const token =
      req.headers.authorization?.replace("Bearer ", "") ??
      getTokenFromCookies(req);

    try {
      if (token) await auth.logoutDurable(token);
      clearAuthCookies(res);
      res.json({ success: true });
    } catch (error) {
      handlePlatformMutationError(error, res);
    }
  });

  router.post("/auth/refresh", async (req, res) => {
    const refreshToken =
      getRefreshTokenFromCookies(req) ??
      (typeof req.body?.refreshToken === "string"
        ? req.body.refreshToken
        : null);
    if (!refreshToken) {
      res
        .status(400)
        .json({ success: false, error: "Refresh credential required" });
      return;
    }

    try {
      const result = await auth.refreshSessionDurable(refreshToken);
      if (!result.success) {
        res.status(401).json({ success: false, error: result.error });
        return;
      }
      setAuthCookies(res, result.token!, result.refreshToken!);
      res.json({
        success: true,
        data: { refreshed: true },
      });
    } catch (error) {
      handlePlatformMutationError(error, res);
    }
  });

  router.post("/auth/forgot-password", (req, res) => {
    const { email } = req.body;
    if (!email || typeof email !== "string") {
      res.status(400).json({ success: false, error: "email required" });
      return;
    }
    res.status(202).json({
      success: true,
      data: {
        accepted: true,
        deliveryConfigured: Boolean(process.env.EMAIL_PROVIDER),
      },
    });
  });

  router.get("/auth/me", async (req, res) => {
    const token =
      req.headers.authorization?.replace("Bearer ", "") ??
      getTokenFromCookies(req);
    if (!token) {
      res.status(401).json({ success: false, error: "No token provided" });
      return;
    }
    const session = await auth.validateToken(token);
    if (!session) {
      res
        .status(401)
        .json({ success: false, error: "Invalid or expired token" });
      return;
    }
    const user = users.getById(session.userId);
    res.json({ success: true, data: { user, role: session.role } });
  });

  // ─── Users ────────────────────────────────────────────────

  router.post("/users", async (req, res) => {
    if (!(await requirePlatformOperator(req, res))) return;
    const { email, displayName, tier } = req.body;
    if (!email || !displayName) {
      res
        .status(400)
        .json({ success: false, error: "email and displayName required" });
      return;
    }
    const existing = users.getByEmail(email);
    if (existing) {
      res
        .status(409)
        .json({ success: false, error: "Email already registered" });
      return;
    }

    try {
      const user = await users.createDurable({ email, displayName, tier });
      res.json({ success: true, data: user });
    } catch (error) {
      handlePlatformMutationError(error, res);
    }
  });

  router.get("/users/:id", async (req, res) => {
    if (!(await requireSelf(req, res, req.params.id))) return;
    const user = users.getById(req.params.id);
    if (!user) {
      res.status(404).json({ success: false, error: "User not found" });
      return;
    }
    res.json({ success: true, data: user });
  });

  router.patch("/users/:id", async (req, res) => {
    if (!(await requireSelf(req, res, req.params.id))) return;
    const { email, displayName } = req.body;
    const existing = typeof email === "string" ? users.getByEmail(email) : null;
    if (existing && existing.id !== req.params.id) {
      res
        .status(409)
        .json({ success: false, error: "Email already registered" });
      return;
    }

    try {
      const updated = await users.updateProfileDurable(req.params.id, {
        email: typeof email === "string" ? email : undefined,
        displayName: typeof displayName === "string" ? displayName : undefined,
      });
      if (!updated) {
        res.status(404).json({ success: false, error: "User not found" });
        return;
      }
      res.json({ success: true, data: updated });
    } catch (error) {
      handlePlatformMutationError(error, res);
    }
  });

  router.get("/users/:id/preferences", async (req, res) => {
    if (!(await requireSelf(req, res, req.params.id))) return;
    res.json({
      success: true,
      data:
        preferences.get(req.params.id) ??
        ({
          appearance: "dark",
          notifications: {
            product: true,
            generation: true,
            marketing: false,
          },
        } satisfies UserPreferences),
    });
  });

  router.put("/users/:id/preferences", async (req, res) => {
    if (!(await requireSelf(req, res, req.params.id))) return;
    const current =
      preferences.get(req.params.id) ??
      ({
        appearance: "dark",
        notifications: {
          product: true,
          generation: true,
          marketing: false,
        },
      } satisfies UserPreferences);
    const next: UserPreferences = {
      appearance:
        req.body.appearance === "system" || req.body.appearance === "dark"
          ? req.body.appearance
          : current.appearance,
      notifications: {
        ...current.notifications,
        ...(req.body.notifications ?? {}),
      },
    };
    preferences.set(req.params.id, next);
    res.json({ success: true, data: next });
  });

  // ─── API Keys ───────────────────────────────────────────────────────────

  /** Issue a new API key for the authenticated user. */
  router.post("/api-keys", async (req, res) => {
    const userId = (req as unknown as { user?: { userId?: string } }).user
      ?.userId;
    if (!userId) {
      res
        .status(401)
        .json({ success: false, error: "Authentication required" });
      return;
    }

    const { label, capabilities, resourceScopes } = req.body ?? {};
    const apiKeyStore = getApiKeyStore();

    try {
      const issued = await apiKeyStore.issueDurable(
        `rai_${randomBytes(8).toString("hex")}_${randomBytes(32).toString("hex")}`,
        {
          label: typeof label === "string" ? label : undefined,
          ownerId: userId,
          capabilities: Array.isArray(capabilities) ? capabilities : undefined,
          resourceScopes: Array.isArray(resourceScopes)
            ? resourceScopes
            : undefined,
        },
      );

      res.json({
        success: true,
        data: {
          id: issued.id,
          key: issued.key, // Only returned once at creation
          createdAt: new Date().toISOString(),
        } as { id: string; key: string; createdAt: string },
      });
    } catch (error) {
      handlePlatformMutationError(error, res);
    }
  });

  /** List API keys for the authenticated user (redacted, no secrets). */
  router.get("/api-keys", async (req, res) => {
    const userId = (req as unknown as { user?: { userId?: string } }).user
      ?.userId;
    if (!userId) {
      res
        .status(401)
        .json({ success: false, error: "Authentication required" });
      return;
    }

    const apiKeyStore = getApiKeyStore();
    const keys = apiKeyStore
      .list()
      .filter((key) => key.ownerId === userId)
      .map((key): RedactedApiKey => ({
        id: key.id,
        createdAt: key.createdAt,
        label: key.label,
        capabilities: key.capabilities,
        resourceScopes: key.resourceScopes,
        revokedAt: key.revokedAt,
        ownerId: key.ownerId,
      }));

    res.json({
      success: true,
      data: keys,
    });
  });

  /** Revoke/delete an API key. */
  router.delete("/api-keys/:id", async (req, res) => {
    const userId = (req as unknown as { user?: { userId?: string } }).user
      ?.userId;
    if (!userId) {
      res
        .status(401)
        .json({ success: false, error: "Authentication required" });
      return;
    }

    const { id } = req.params;
    const apiKeyStore = getApiKeyStore();

    try {
      // Verify ownership
      const existingKey = apiKeyStore.list().find((k) => k.id === id);
      if (!existingKey) {
        res.status(404).json({ success: false, error: "API key not found" });
        return;
      }
      if (existingKey.ownerId !== userId && !existingKey.revokedAt) {
        res.status(403).json({ success: false, error: "Access denied" });
        return;
      }

      const revoked = await apiKeyStore.revokeDurable(id);
      res.json({
        success: true,
        data: { revoked },
      });
    } catch (error) {
      handlePlatformMutationError(error, res);
    }
  });

  router.get("/users/:id/limits", async (req, res) => {
    if (!(await requireSelf(req, res, req.params.id))) return;
    const check = users.checkLimits(req.params.id);
    res.json({ success: true, data: check });
  });

  router.delete("/users/:id", deletionRateLimiter, async (req, res) => {
    if (!(await requireSelf(req, res, req.params.id))) return;
    const { confirmationCode, password } = req.body ?? {};

    // Require 2FA confirmation code for account deletion
    if (!confirmationCode || typeof confirmationCode !== "string") {
      res.status(400).json({
        success: false,
        error: "Confirmation code required for account deletion",
      });
      return;
    }

    // TODO: Verify 2FA/TOTP code here
    // For now, accept a hardcoded confirmation string for testing
    // In production, integrate with TOTP verification
    if (confirmationCode !== "DELETE-MY-ACCOUNT") {
      res.status(400).json({
        success: false,
        error:
          "Invalid confirmation code. Type 'DELETE-MY-ACCOUNT' to confirm.",
      });
      return;
    }

    // Re-authentication. The typed phrase above only guards against a slip of
    // the mouse; the password is what a stolen session cannot supply.
    if (typeof password !== "string" || password === "") {
      res.status(400).json({
        success: false,
        error: "Current password required for account deletion",
      });
      return;
    }

    try {
      const userId = req.params.id;

      if (!(await auth.verifyPasswordForUser(userId, password))) {
        // A refused attempt is evidence of abuse, so it is recorded durably.
        // The audit write must not change the answer the caller gets.
        const refusal = {
          id: `audit-${randomBytes(8).toString("hex")}`,
          event_type: "user.deletion_refused",
          user_id: userId,
          created_at: new Date().toISOString(),
          details: { reason: "password_mismatch" },
        };
        await storage
          .setDurable("audit_logs", refusal.id, refusal)
          .catch(() => undefined);
        res.status(403).json({ success: false, error: "Invalid credentials" });
        return;
      }

      // Resolve the account first: a missing account must not revoke anything.
      const removeUser = users.prepareDelete(userId);
      if (!removeUser) {
        res.status(404).json({ success: false, error: "User not found" });
        return;
      }

      // API keys live in their own store; revoking is idempotent, so a retry
      // after a failed batch below is safe.
      const apiKeyStore = getApiKeyStore();
      const userKeys = apiKeyStore
        .list()
        .filter((key) => key.ownerId === userId && !key.revokedAt);
      for (const key of userKeys) {
        await apiKeyStore.revokeDurable(key.id);
      }

      const auditEntry = {
        id: `audit-${randomBytes(8).toString("hex")}`,
        event_type: "user.deleted",
        user_id: userId,
        created_at: new Date().toISOString(),
        details: {
          apiKeysRevoked: userKeys.length,
        },
      };

      // One durable batch: the user record, every credential, role, session and
      // refresh credential of that user, and the audit entry. Either the account
      // is gone with its logins and the audit is written, or nothing changed.
      await storage.applyDurableBatch([
        removeUser,
        ...auth.prepareAccountRemoval(userId),
        {
          operation: "set",
          collection: "audit_logs",
          id: auditEntry.id,
          data: auditEntry,
          requireAbsent: true,
        },
      ]);

      res.json({
        success: true,
        data: { deleted: true, apiKeysRevoked: userKeys.length },
      });
    } catch (error) {
      handlePlatformMutationError(error, res);
    }
  });

  // ─── Versions ─────────────────────────────────────────────

  router.get("/versions/:projectId", async (req, res) => {
    if (!(await access.requireProjectAccess(req, res, req.params.projectId)))
      return;
    const history = versions.getHistory(req.params.projectId);
    res.json({ success: true, data: history });
  });

  router.post("/versions/:projectId", async (req, res) => {
    if (!(await access.requireProjectAccess(req, res, req.params.projectId)))
      return;
    const {
      label,
      pipelineId,
      scriptCount,
      assetCount,
      qualityScore,
      snapshot,
    } = req.body;
    const version = versions.save(req.params.projectId, {
      projectId: req.params.projectId,
      label: label ?? "auto",
      pipelineId,
      scriptCount: scriptCount ?? 0,
      assetCount: assetCount ?? 0,
      qualityScore: qualityScore ?? 0,
      snapshot: snapshot ?? {},
    });
    res.json({ success: true, data: version });
  });

  // ─── Agent Registry ───────────────────────────────────────

  router.get("/registry/agents", (req, res) => {
    if (
      !requireApiKeyCapability(
        req,
        res,
        "system.platform.registry.agents.list",
        "platform-agent-registry",
      )
    ) {
      return;
    }
    res.json({ success: true, data: registry.getActive() });
  });

  router.get("/registry/agents/:id", (req, res) => {
    if (
      !requireApiKeyCapability(
        req,
        res,
        "system.platform.registry.agent.read",
        "platform-agent-registry",
      )
    ) {
      return;
    }
    const agent = registry.get(req.params.id);
    if (!agent) {
      res.status(404).json({ success: false, error: "Agent not found" });
      return;
    }
    res.json({ success: true, data: agent });
  });

  return router;
}

function handlePlatformMutationError(error: unknown, res: Response): void {
  if (error instanceof DurableStorageError) {
    res.status(503).json({
      success: false,
      error: "Durable storage is temporarily unavailable",
    });
    return;
  }

  console.error("[platform]", error);
  res.status(500).json({ success: false, error: "Platform request failed" });
}
