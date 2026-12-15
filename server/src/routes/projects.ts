import { Router, type Request, type Response } from "express";
import {
  SaaSProjectRepository,
  type SaaSProject,
  type SaaSProjectUpdate,
} from "../platform/projects";
import {
  DurableStorageConflictError,
  DurableStorageError,
  type StorageProvider,
} from "../platform/storage/StorageProvider";
import type { AuthService } from "../platform/auth/AuthService";
import { authService } from "../platform/auth/authServiceInstance";
import {
  StorageGenerationHistoryRepository,
  type GenerationHistoryRepository,
} from "../projects/repository/generationHistory.repository";
import { StorageBlueprintRepository } from "../projects/repository/storageBlueprint.repository";
import type { IBlueprintRepository } from "../projects/repository/blueprint.repository";
import { getTokenFromCookies } from "../common/middleware/cookies";
import { getRequestApiKeyPrincipal } from "../common/middleware/security";
import {
  createResourceAuthorizer,
  type ProjectAccessCheck,
} from "./resourceAuthorization";
import {
  DesignInputError,
  hasContent,
  mergeGameConcept,
  mergeMapEnvironment,
  parseGameConceptPatch,
  parseMapEnvironmentPatch,
  mergeGameplayConfiguration,
  parseGameplayConfigurationPatch,
  type GameConceptConfig,
  type MapEnvironmentConfig,
  type GameplayConfigurationConfig,
} from "../types/projectDesignInputs";
import { ProjectDeletionCoordinator } from "../platform/projects/ProjectDeletionCoordinator";
import {
  createProductPlanStore,
  type ProductPlanStore,
} from "../productPlan/productPlanStore";
import { generationClaimProjectDeletion } from "../platform/projects/ProjectLifecycleCoordinator";

export interface ProjectAccessControl {
  getRequestUserId(req: Request): Promise<string | null>;
  requireAuthenticatedUser(req: Request, res: Response): Promise<string | null>;
  requireProjectAccess(
    req: Request,
    res: Response,
    projectId: string,
    apiKeyCapability?: string,
  ): Promise<boolean>;
  hasProjectAccess?(
    req: Request,
    projectId: string,
    apiKeyCapability?: string,
  ): Promise<boolean>;
}

/**
 * A project access control that provides the concealing check.
 *
 * `hasProjectAccess` is optional on the interface because older callers only
 * ever needed `requireProjectAccess`. Anything built by `createProjectRuntime`
 * always provides it, and routes that conceal resource existence depend on it,
 * so the runtime states that rather than leaving each route to hope.
 */
export type ConcealingProjectAccess = ProjectAccessControl & {
  hasProjectAccess: ProjectAccessCheck;
};

export interface ProjectRuntime {
  projectRepository: SaaSProjectRepository;
  generationHistory: GenerationHistoryRepository;
  blueprintRepository: IBlueprintRepository;
  /**
   * PROJECT-ERASURE-1 / PROJECT-ERASURE-2. Deletes a project and every
   * directly project-owned durable record (blueprint, blueprint versions,
   * generation executions, blueprint change proposals, generation history,
   * generation active claim, generation start requests) as one atomic
   * transaction. Routes must go through this rather than deleting the
   * project record on its own.
   */
  deletion: ProjectDeletionCoordinator;
  /** Durable ProductPlan store; also a deletion child, so plans are erased with their project. */
  productPlans: ProductPlanStore;
  access: ConcealingProjectAccess;
  /**
   * The provider both repositories above are built on. Exposed so a caller that
   * must commit several collections in one transaction can reach
   * `applyDurableBatch` instead of issuing independent writes.
   */
  storage: StorageProvider;
}

type RequestWithSession = Request & { user?: { userId?: string } };

export function createProjectRuntime(
  storage: StorageProvider,
  auth: AuthService = authService,
): ProjectRuntime {
  const projectRepository = new SaaSProjectRepository(storage);
  const generationHistory = new StorageGenerationHistoryRepository(storage);
  const blueprintRepository = new StorageBlueprintRepository(storage);
  const productPlans = createProductPlanStore(storage);
  const deletion = new ProjectDeletionCoordinator(storage, [
    blueprintRepository,
    generationHistory,
    generationClaimProjectDeletion(storage),
    productPlans,
  ]);

  const getRequestUserId = async (req: Request): Promise<string | null> => {
    const attachedUserId = (req as RequestWithSession).user?.userId;
    if (attachedUserId) return attachedUserId;

    const token =
      req.headers.authorization?.replace("Bearer ", "") ??
      getTokenFromCookies(req);
    if (!token) return null;
    return (await auth.validateToken(token))?.userId ?? null;
  };

  const requireAuthenticatedUser = async (
    req: Request,
    res: Response,
  ): Promise<string | null> => {
    const userId = await getRequestUserId(req);
    if (userId) return userId;
    res.status(401).json({ success: false, error: "Authentication required" });
    return null;
  };

  const requireProjectAccess = async (
    req: Request,
    res: Response,
    projectId: string,
    apiKeyCapability?: string,
  ): Promise<boolean> => {
    const principal = getRequestApiKeyPrincipal(req);
    if (principal) {
      // Whether the credential may be used for this kind of operation at all is
      // a fact about the credential, not about any project, so it stays a plain
      // 403. It tells the caller nothing about what exists.
      if (
        !apiKeyCapability ||
        !principal.capabilities.includes(apiKeyCapability)
      ) {
        res.status(403).json({
          success: false,
          error: "API key is not permitted for this route",
        });
        return false;
      }
    } else {
      const userId = await requireAuthenticatedUser(req, res);
      if (!userId) return false;
    }

    // SEC-PROJECT-ACCESS-DISCLOSURE-001. This used to answer 404 for a project
    // that did not exist and 403 for one that existed and belonged to someone
    // else, so any authenticated caller could enumerate real project ids
    // through the control every project-scoped route depends on. Routed through
    // the canonical helper, both answer alike.
    //
    // The project is its own authoritative project, which is the degenerate
    // case of the helper's rule. The rule still holds: what gets authorized is
    // what the loader returned, not the string the caller sent.
    const project = await requireOwned(req, res, {
      resource: "Project",
      id: projectId,
      load: (id: string) => projectRepository.get(id),
      projectOf: (loaded) => loaded.id,
      capability: apiKeyCapability,
    });
    return project !== null;
  };

  const hasProjectAccess = async (
    req: Request,
    projectId: string,
    apiKeyCapability?: string,
  ): Promise<boolean> => {
    const apiKeyPrincipal = getRequestApiKeyPrincipal(req);
    if (apiKeyPrincipal) {
      return Boolean(
        apiKeyCapability &&
        projectRepository.get(projectId) &&
        apiKeyPrincipal.capabilities.includes(apiKeyCapability) &&
        apiKeyPrincipal.resourceScopes.includes(projectId),
      );
    }
    const userId = await getRequestUserId(req);
    return Boolean(
      userId &&
      projectRepository.get(projectId) &&
      projectRepository.verifyOwnership(projectId, userId),
    );
  };

  // Built on the concealing check above, and referenced by requireProjectAccess
  // which is declared earlier: both are only ever invoked per request, long
  // after this module has finished initialising.
  const requireOwned = createResourceAuthorizer(hasProjectAccess);

  return {
    projectRepository,
    generationHistory,
    blueprintRepository,
    productPlans,
    deletion,
    storage,
    access: {
      getRequestUserId,
      requireAuthenticatedUser,
      requireProjectAccess,
      hasProjectAccess,
    },
  };
}

/**
 * Projects API consumed by the standalone Frontend repository.
 * The response shape intentionally keeps its existing `type`/`progress` aliases
 * while the internal model remains `gameType`/`qualityScore`.
 */
export function createProjectsRouter(runtime: ProjectRuntime): Router {
  const router = Router();
  const {
    projectRepository: projects,
    generationHistory,
    deletion,
    access,
  } = runtime;

  router.get("/", async (req, res) => {
    const userId = await access.requireAuthenticatedUser(req, res);
    if (!userId) return;
    res.json({
      success: true,
      data: projects.getByOwner(userId).map(toProjectResponse),
    });
  });

  router.get("/:id", async (req, res) => {
    if (!(await access.requireProjectAccess(req, res, req.params.id))) return;
    const project = projects.get(req.params.id);
    res.json({
      success: true,
      data: project ? toProjectResponse(project) : null,
    });
  });

  router.get("/:id/history", async (req, res) => {
    if (!(await access.requireProjectAccess(req, res, req.params.id))) return;
    res.json({
      success: true,
      data: generationHistory.getByProject(req.params.id),
    });
  });

  router.post("/", async (req, res) => {
    const userId = await access.requireAuthenticatedUser(req, res);
    if (!userId) return;

    try {
      const input = readCreateInput(req.body);
      const project = await projects.createDurable(
        userId,
        input.name,
        input.genre,
        input.description,
        input.patch,
      );
      res.json({ success: true, data: toProjectResponse(project) });
    } catch (error) {
      handleProjectInputError(error, res);
    }
  });

  router.put("/:id", async (req, res) => {
    if (!(await access.requireProjectAccess(req, res, req.params.id))) return;

    try {
      const patch = readProjectPatch(req.body);
      const design = readDesignPatch(req.body);
      if (
        Object.keys(patch).length === 0 &&
        design.gameConcept === undefined &&
        design.mapEnvironment === undefined &&
        design.gameplayConfiguration === undefined
      ) {
        throw new ProjectInputError(
          "At least one editable project field is required",
        );
      }
      // Rebuild partial section merges from the latest snapshot on each CAS
      // attempt, preserving concurrent edits across server instances.
      const updated = await projects.updateDurableWith(
        req.params.id,
        (existing) => {
          const finalPatch: SaaSProjectUpdate = { ...patch };
          // Three states per section: absent = never stated, `{}` = explicitly
          // cleared (so the clearing can reach an existing blueprint), non-empty =
          // stated. A section that was never stated stays absent when cleared.
          if (design.gameConcept !== undefined) {
            const merged = mergeGameConcept(
              existing.gameConcept,
              design.gameConcept,
            );
            if (merged) finalPatch.gameConcept = merged;
            else if (existing.gameConcept !== undefined) {
              finalPatch.gameConcept = {};
            }
          }
          if (design.mapEnvironment !== undefined) {
            const merged = mergeMapEnvironment(
              existing.mapEnvironment,
              design.mapEnvironment,
            );
            if (merged) finalPatch.mapEnvironment = merged;
            else if (existing.mapEnvironment !== undefined) {
              finalPatch.mapEnvironment = {};
            }
          }
          if (design.gameplayConfiguration !== undefined) {
            const merged = mergeGameplayConfiguration(
              existing.gameplayConfiguration,
              design.gameplayConfiguration,
            );
            if (merged) finalPatch.gameplayConfiguration = merged;
            else if (existing.gameplayConfiguration !== undefined) {
              finalPatch.gameplayConfiguration = {};
            }
          }
          return finalPatch;
        },
      );
      if (!updated) {
        res.status(404).json({ success: false, error: "Project not found" });
        return;
      }
      res.json({ success: true, data: toProjectResponse(updated) });
    } catch (error) {
      handleProjectInputError(error, res);
    }
  });

  router.delete("/:id", async (req, res) => {
    if (!(await access.requireProjectAccess(req, res, req.params.id))) return;

    try {
      const deleted = await deletion.deleteProject(req.params.id);
      res.json({ success: true, data: { deleted } });
    } catch (error) {
      handleProjectInputError(error, res);
    }
  });

  return router;
}

function readCreateInput(body: unknown): {
  name: string;
  genre: string;
  description: string;
  patch: SaaSProjectUpdate;
} {
  const input = asRecord(body);
  const name = requiredText(input, "name", 120);
  const genre =
    optionalText(input, "genre", 80) ??
    optionalText(input, "type", 80) ??
    "adventure";
  const description = optionalText(input, "description", 10000, true) ?? "";
  const patch = readProjectPatch(input);
  const design = readDesignPatch(input);
  if (design.gameConcept !== undefined) {
    const gameConcept = mergeGameConcept(undefined, design.gameConcept);
    if (gameConcept) patch.gameConcept = gameConcept;
  }
  if (design.mapEnvironment !== undefined) {
    const mapEnvironment = mergeMapEnvironment(
      undefined,
      design.mapEnvironment,
    );
    if (mapEnvironment) patch.mapEnvironment = mapEnvironment;
  }
  if (design.gameplayConfiguration !== undefined) {
    const gameplayConfiguration = mergeGameplayConfiguration(
      undefined,
      design.gameplayConfiguration,
    );
    if (gameplayConfiguration) {
      patch.gameplayConfiguration = gameplayConfiguration;
    }
  }
  return { name, genre, description, patch };
}

function readProjectPatch(body: unknown): SaaSProjectUpdate {
  const input = asRecord(body);
  const forbidden = [
    "id",
    "ownerId",
    "status",
    "qualityScore",
    "generationCount",
    "scriptCount",
    "assetCount",
    "createdAt",
    "updatedAt",
  ].find((field) => field in input);
  if (forbidden) {
    throw new ProjectInputError(`${forbidden} is managed by the server`);
  }

  const patch: SaaSProjectUpdate = {};
  const name = optionalText(input, "name", 120);
  const description = optionalText(input, "description", 10000, true);
  const genre = optionalText(input, "genre", 80);
  const gameType =
    optionalText(input, "gameType", 80) ?? optionalText(input, "type", 80);
  const difficulty = optionalText(input, "difficulty", 40);
  const players = optionalText(input, "players", 40);
  const targetAudience = optionalText(input, "targetAudience", 80);
  const coverUrl = optionalText(input, "coverUrl", 2048, true);
  // Empty string is kept on purpose: it is the explicit "cleared" value that
  // the blueprint sync turns into removing the stale requirement.
  const additionalRequirements = optionalText(
    input,
    "additionalRequirements",
    4000,
    true,
  );

  if (name !== undefined) patch.name = name;
  if (additionalRequirements !== undefined)
    patch.additionalRequirements = additionalRequirements;
  if (description !== undefined) patch.description = description;
  if (genre !== undefined) patch.genre = genre;
  if (gameType !== undefined) patch.gameType = gameType;
  if (difficulty !== undefined) patch.difficulty = difficulty;
  if (players !== undefined) patch.players = players;
  if (targetAudience !== undefined) patch.targetAudience = targetAudience;
  if (coverUrl !== undefined) patch.coverUrl = coverUrl || undefined;
  return patch;
}

function readDesignPatch(body: unknown): {
  gameConcept?: Partial<GameConceptConfig>;
  mapEnvironment?: Partial<MapEnvironmentConfig>;
  gameplayConfiguration?: Partial<GameplayConfigurationConfig>;
} {
  const input = asRecord(body);
  const out: {
    gameConcept?: Partial<GameConceptConfig>;
    mapEnvironment?: Partial<MapEnvironmentConfig>;
    gameplayConfiguration?: Partial<GameplayConfigurationConfig>;
  } = {};
  try {
    if (Object.prototype.hasOwnProperty.call(input, "gameConcept")) {
      out.gameConcept = parseGameConceptPatch(input.gameConcept);
    }
    if (Object.prototype.hasOwnProperty.call(input, "mapEnvironment")) {
      out.mapEnvironment = parseMapEnvironmentPatch(input.mapEnvironment);
    }
    if (Object.prototype.hasOwnProperty.call(input, "gameplayConfiguration")) {
      out.gameplayConfiguration = parseGameplayConfigurationPatch(
        input.gameplayConfiguration,
      );
    }
  } catch (error) {
    if (error instanceof DesignInputError) {
      throw new ProjectInputError(error.message);
    }
    throw error;
  }
  return out;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ProjectInputError("Project input must be an object");
  }
  return value as Record<string, unknown>;
}

function requiredText(
  input: Record<string, unknown>,
  field: string,
  max: number,
): string {
  const value = optionalText(input, field, max);
  if (!value) throw new ProjectInputError(`${field} is required`);
  return value;
}

function optionalText(
  input: Record<string, unknown>,
  field: string,
  max: number,
  allowEmpty = false,
): string | undefined {
  if (!(field in input)) return undefined;
  const value = input[field];
  if (typeof value !== "string") {
    throw new ProjectInputError(`${field} must be a string`);
  }
  const trimmed = value.trim();
  if (!allowEmpty && !trimmed) {
    throw new ProjectInputError(`${field} cannot be empty`);
  }
  if (trimmed.length > max) {
    throw new ProjectInputError(`${field} must not exceed ${max} characters`);
  }
  return trimmed;
}

function toProjectResponse(project: SaaSProject) {
  return {
    id: project.id,
    name: project.name,
    type: project.gameType ?? project.genre,
    gameType: project.gameType ?? project.genre,
    genre: project.genre,
    description: project.description,
    difficulty: project.difficulty,
    players: project.players,
    // Absent = not stated. Reported as null, like additionalRequirements, so a
    // client never has to invent a value for it.
    targetAudience: project.targetAudience ?? null,
    coverUrl: project.coverUrl,
    additionalRequirements: project.additionalRequirements?.trim()
      ? project.additionalRequirements
      : null,
    // An explicitly cleared (empty) section is internal state, not contract:
    // it is reported the same as one that was never stated.
    gameConcept: hasContent(project.gameConcept) ? project.gameConcept : null,
    mapEnvironment: hasContent(project.mapEnvironment)
      ? project.mapEnvironment
      : null,
    gameplayConfiguration: hasContent(project.gameplayConfiguration)
      ? project.gameplayConfiguration
      : null,
    status: project.status,
    progress: project.qualityScore,
    qualityScore: project.qualityScore,
    createdAt: new Date(project.createdAt).toISOString(),
    updatedAt: new Date(project.updatedAt).toISOString(),
  };
}

class ProjectInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectInputError";
  }
}

function handleProjectInputError(error: unknown, res: Response): void {
  if (error instanceof DurableStorageConflictError) {
    res.status(409).json({
      success: false,
      error: "Project was modified concurrently; reload and retry",
    });
    return;
  }
  if (error instanceof ProjectInputError) {
    res.status(400).json({ success: false, error: error.message });
    return;
  }
  if (error instanceof DurableStorageError) {
    console.error("[projects] durable mutation rejected", error);
    res.status(503).json({
      success: false,
      error: "Durable storage is temporarily unavailable",
    });
    return;
  }
  console.error("[projects]", error);
  res.status(500).json({ success: false, error: "Project request failed" });
}
