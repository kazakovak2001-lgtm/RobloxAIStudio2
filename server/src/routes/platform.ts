/**
 * Platform API — User management, versioning, and agent registry.
 */

import { Router, type Request, type Response } from "express";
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
import { CustomAgentRepository } from "../platform/customAgents/CustomAgentRepository";
import {
  setAuthCookies,
  clearAuthCookies,
  getTokenFromCookies,
  getRefreshTokenFromCookies,
} from "../common/middleware/cookies";
import type { ProjectAccessControl } from "./projects";
import {
  loginRateLimiter,
  requireApiKeyCapability,
} from "../common/middleware/security";
import type {
  CreateCustomAgentInput,
  UpdateCustomAgentInput,
} from "../platform/customAgents/CustomAgentTypes";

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
    if (process.env.NODE_ENV !== "production") return true;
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
    const { email, password, displayName } = req.body;
    if (!email || !password || !displayName) {
      res.status(400).json({
        success: false,
        error: "email, password, and displayName required",
      });
      return;
    }

    const preparedUser = users.prepareCreate({ email, displayName });
    const preparedAuth = await auth.prepareRegistration(
      preparedUser.user.email,
      password,
      preparedUser.user.id,
    );
    if (users.getByEmail(preparedAuth.normalizedEmail)) {
      res
        .status(409)
        .json({ success: false, error: "Email already registered" });
      return;
    }

    try {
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
        error.id === preparedAuth.normalizedEmail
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
    const { email, password } = req.body;
    if (!email || !password) {
      res
        .status(400)
        .json({ success: false, error: "email and password required" });
      return;
    }
    const user = users.getByEmail(email);
    if (!user) {
      res.status(401).json({ success: false, error: "Invalid credentials" });
      return;
    }

    try {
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

  router.get("/users/:id/limits", async (req, res) => {
    if (!(await requireSelf(req, res, req.params.id))) return;
    const check = users.checkLimits(req.params.id);
    res.json({ success: true, data: check });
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

  // ─── Custom Agents ────────────────────────────────────────────────

  const customAgents = new CustomAgentRepository(storage);

  router.post("/custom-agents", async (req: Request, res: Response) => {
    const userId = await access.requireAuthenticatedUser(req, res);
    if (!userId) return;

    const input: CreateCustomAgentInput = req.body;
    if (!input.name || !input.role || !input.capabilities) {
      res.status(400).json({
        success: false,
        error: "name, role, and capabilities are required",
      });
      return;
    }

    // Check tier limits
    const user = users.getById(userId);
    const tierCheck = customAgents.checkTierLimits(userId, user ?? undefined);
    if (!tierCheck.allowed) {
      res.status(403).json({
        success: false,
        error: tierCheck.reason,
      });
      return;
    }

    try {
      const agent = await customAgents.createDurable(userId, input);
      res.status(201).json({
        success: true,
        data: agent,
      });
    } catch (error) {
      if (
        error instanceof DurableStorageConflictError &&
        error.collection === "custom_agents"
      ) {
        res.status(409).json({
          success: false,
          error: "Custom agent with this ID may already exist",
        });
        return;
      }
      handlePlatformMutationError(error, res);
    }
  });

  router.get("/custom-agents", async (req: Request, res: Response) => {
    const userId = await access.requireAuthenticatedUser(req, res);
    if (!userId) return;

    const agents = customAgents.getByUser(userId);
    res.json({
      success: true,
      data: agents,
    });
  });

  router.get("/custom-agents/:id", async (req: Request, res: Response) => {
    const userId = await access.requireAuthenticatedUser(req, res);
    if (!userId) return;

    const agent = customAgents.getById(req.params.id);
    if (!agent) {
      res.status(404).json({
        success: false,
        error: "Custom agent not found",
      });
      return;
    }

    if (agent.createdBy !== userId) {
      res.status(403).json({
        success: false,
        error: "Access denied",
      });
      return;
    }

    res.json({
      success: true,
      data: agent,
    });
  });

  router.patch("/custom-agents/:id", async (req: Request, res: Response) => {
    const userId = await access.requireAuthenticatedUser(req, res);
    if (!userId) return;

    const updates: UpdateCustomAgentInput = req.body;

    try {
      const updated = await customAgents.updateDurable(
        req.params.id,
        userId,
        updates,
      );
      if (!updated) {
        res.status(404).json({
          success: false,
          error: "Custom agent not found or access denied",
        });
        return;
      }
      res.json({
        success: true,
        data: updated,
      });
    } catch (error) {
      handlePlatformMutationError(error, res);
    }
  });

  router.delete("/custom-agents/:id", async (req: Request, res: Response) => {
    const userId = await access.requireAuthenticatedUser(req, res);
    if (!userId) return;

    try {
      const deleted = await customAgents.deleteDurable(req.params.id, userId);
      if (!deleted) {
        res.status(404).json({
          success: false,
          error: "Custom agent not found or access denied",
        });
        return;
      }
      res.json({
        success: true,
        data: { deleted: true },
      });
    } catch (error) {
      handlePlatformMutationError(error, res);
    }
  });

  router.get(
    "/custom-agents/check-limits",
    async (req: Request, res: Response) => {
      const userId = await access.requireAuthenticatedUser(req, res);
      if (!userId) return;

      const user = users.getById(userId);
      const limits = customAgents.checkTierLimits(userId, user ?? undefined);
      res.json({
        success: true,
        data: limits,
      });
    },
  );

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
