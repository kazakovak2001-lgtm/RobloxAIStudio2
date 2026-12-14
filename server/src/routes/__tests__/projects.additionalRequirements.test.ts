import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express, { type Request, type Response } from "express";
import { describe, expect, it } from "vitest";
import { SaaSProjectRepository } from "../../platform/projects";
import { InMemoryStorageProvider } from "../../platform/storage/StorageProvider";
import { ProjectDeletionCoordinator } from "../../platform/projects/ProjectDeletionCoordinator";
import { StorageBlueprintRepository } from "../../projects/repository/storageBlueprint.repository";
import { createProjectsRouter, type ProjectRuntime } from "../projects";
import { buildProjectBlueprintInput } from "../game-generation";

/**
 * API-level regression for `additionalRequirements` and the UI difficulty and
 * player labels: the create and update routes must accept them, store them on
 * the project, and the canonical blueprint builder must read the stored record.
 */

const emptyHistory = {
  async record() {},
  getByProject: () => [],
  getByPipeline: () => null,
  getAll: () => [],
  prepareProjectDeletion: () => [],
};

function makeRuntime(storage: InMemoryStorageProvider): ProjectRuntime {
  const blueprintRepository = new StorageBlueprintRepository(storage);
  const projectRepository = new SaaSProjectRepository(storage);
  const userOf = (req: Request) => String(req.headers["x-user"] ?? "owner");
  return {
    projectRepository,
    generationHistory: emptyHistory,
    blueprintRepository,
    deletion: new ProjectDeletionCoordinator(storage, [
      blueprintRepository,
      emptyHistory,
    ]),
    storage,
    access: {
      getRequestUserId: async (req: Request) => userOf(req),
      requireAuthenticatedUser: async (req: Request) => userOf(req),
      requireProjectAccess: async (req: Request, res: Response, id: string) => {
        if (projectRepository.verifyOwnership(id, userOf(req))) return true;
        res.status(404).json({ success: false, error: "Project not found" });
        return false;
      },
      hasProjectAccess: async (req: Request, id: string) =>
        projectRepository.verifyOwnership(id, userOf(req)),
    },
  };
}

type Call = (
  method: string,
  path: string,
  body?: Record<string, unknown>,
) => Promise<{ status: number; body: { data?: any; error?: string } }>;

async function withServer<T>(
  rt: ProjectRuntime,
  cb: (call: Call) => Promise<T>,
): Promise<T> {
  const app = express();
  app.use(express.json());
  app.use("/projects", createProjectsRouter(rt));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const call: Call = async (method, path, body) => {
    const r = await fetch(`http://127.0.0.1:${port}/projects${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        "x-user": "owner",
        authorization: "Bearer owner",
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return {
      status: r.status,
      body: (await r.json()) as { data?: any; error?: string },
    };
  };
  try {
    return await cb(call);
  } finally {
    await new Promise<void>((res, rej) =>
      server.close((e) => (e ? rej(e) : res())),
    );
  }
}

describe("projects API — additionalRequirements and UI labels", () => {
  it("create stores the requirements and the UI labels; GET returns them", async () => {
    const rt = makeRuntime(new InMemoryStorageProvider());
    await withServer(rt, async (call) => {
      const created = await call("POST", "", {
        name: "Obby",
        genre: "Adventure",
        description: "Checkpoint obby.",
        difficulty: "Expert",
        players: "30+",
        additionalRequirements: "  Five checkpoints. No NPCs.  ",
      });
      expect(created.status).toBe(200);
      const id = created.body.data.id;
      expect(created.body.data.additionalRequirements).toBe(
        "Five checkpoints. No NPCs.",
      );

      const got = await call("GET", `/${id}`);
      expect(got.body.data.additionalRequirements).toBe(
        "Five checkpoints. No NPCs.",
      );
      expect(got.body.data.difficulty).toBe("Expert");
      expect(got.body.data.players).toBe("30+");
    });
  });

  it("a blank update clears the requirements; they read back as null", async () => {
    const rt = makeRuntime(new InMemoryStorageProvider());
    await withServer(rt, async (call) => {
      const created = await call("POST", "", {
        name: "Obby",
        additionalRequirements: "No NPCs.",
      });
      const id = created.body.data.id;

      const cleared = await call("PUT", `/${id}`, {
        additionalRequirements: "",
      });
      expect(cleared.status).toBe(200);
      expect(cleared.body.data.additionalRequirements).toBeNull();
    });
  });

  it("rejects an over-long requirements text with 400", async () => {
    const rt = makeRuntime(new InMemoryStorageProvider());
    await withServer(rt, async (call) => {
      const res = await call("POST", "", {
        name: "Obby",
        additionalRequirements: "x".repeat(4001),
      });
      expect(res.status).toBe(400);
    });
  });

  it("the stored project feeds the canonical blueprint with mapped values", async () => {
    const storage = new InMemoryStorageProvider();
    const rt = makeRuntime(storage);
    await withServer(rt, async (call) => {
      const created = await call("POST", "", {
        name: "Obby",
        gameType: "Obby",
        genre: "Adventure",
        description: "Checkpoint obby.",
        targetAudience: "all ages",
        difficulty: "Hard",
        players: "7–15",
        additionalRequirements: "Exactly five checkpoints.",
      });
      const stored = rt.projectRepository.get(created.body.data.id);
      expect(stored).not.toBeNull();

      const blueprint = buildProjectBlueprintInput(stored!);
      expect(blueprint.difficulty).toBe("hard");
      expect(blueprint.estimated_players).toBe("large-group");
      expect(blueprint.additional_requirements).toBe(
        "Exactly five checkpoints.",
      );
      expect(blueprint.assumed_fields).toEqual([]);
    });
  });
});
