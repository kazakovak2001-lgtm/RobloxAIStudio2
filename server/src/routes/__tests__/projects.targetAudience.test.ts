import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express, { type Request, type Response } from "express";
import { describe, expect, it } from "vitest";
import { SaaSProjectRepository } from "../../platform/projects";
import { InMemoryStorageProvider } from "../../platform/storage/StorageProvider";
import { ProjectDeletionCoordinator } from "../../platform/projects/ProjectDeletionCoordinator";
import { StorageBlueprintRepository } from "../../projects/repository/storageBlueprint.repository";
import { createProjectsRouter, type ProjectRuntime } from "../projects";

/**
 * Regression for `targetAudience` on the project API: a value stored by PUT
 * (or create) is returned by GET after a reload, a project that never stated
 * one reports null (never an invented audience), and an update of another
 * field does not drop it. Each test uses two projects where isolation matters.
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

/** Starts a fresh HTTP app over `storage`; a new call simulates a reload. */
async function withServer<T>(
  storage: InMemoryStorageProvider,
  cb: (call: Call) => Promise<T>,
): Promise<T> {
  const app = express();
  app.use(express.json());
  app.use("/projects", createProjectsRouter(makeRuntime(storage)));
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

describe("projects API — targetAudience round trip", () => {
  it("create stores the audience and GET returns it after a reload", async () => {
    const storage = new InMemoryStorageProvider();
    const id = await withServer(storage, async (call) => {
      const created = await call("POST", "", {
        name: "Obby",
        genre: "Adventure",
        description: "Checkpoint obby.",
        targetAudience: "Teens (13-17)",
      });
      expect(created.status).toBe(200);
      expect(created.body.data.targetAudience).toBe("Teens (13-17)");
      return created.body.data.id as string;
    });

    // Reload: a new server and repository over the same durable storage.
    await withServer(storage, async (call) => {
      const got = await call("GET", `/${id}`);
      expect(got.status).toBe(200);
      expect(got.body.data.targetAudience).toBe("Teens (13-17)");
    });
  });

  it("PUT stores the audience; GET after a reload returns the saved value", async () => {
    const storage = new InMemoryStorageProvider();
    const id = await withServer(storage, async (call) => {
      const created = await call("POST", "", {
        name: "Obby",
        genre: "Adventure",
        description: "Checkpoint obby.",
      });
      const id = created.body.data.id as string;
      const updated = await call("PUT", `/${id}`, {
        targetAudience: "Adults (18+)",
      });
      expect(updated.status).toBe(200);
      expect(updated.body.data.targetAudience).toBe("Adults (18+)");
      return id;
    });

    await withServer(storage, async (call) => {
      const got = await call("GET", `/${id}`);
      expect(got.body.data.targetAudience).toBe("Adults (18+)");
    });
  });

  it("a project that never stated an audience reports null, not an invented value", async () => {
    const storage = new InMemoryStorageProvider();
    await withServer(storage, async (call) => {
      const created = await call("POST", "", {
        name: "Obby",
        genre: "Adventure",
        description: "Checkpoint obby.",
      });
      expect(created.status).toBe(200);
      expect(created.body.data.targetAudience).toBeNull();
    });
  });

  it("updating another field keeps the stored audience", async () => {
    const storage = new InMemoryStorageProvider();
    const id = await withServer(storage, async (call) => {
      const created = await call("POST", "", {
        name: "Obby",
        genre: "Adventure",
        description: "Checkpoint obby.",
        targetAudience: "Kids (under 13)",
      });
      const id = created.body.data.id as string;
      const renamed = await call("PUT", `/${id}`, { name: "Obby v2" });
      expect(renamed.status).toBe(200);
      expect(renamed.body.data.name).toBe("Obby v2");
      expect(renamed.body.data.targetAudience).toBe("Kids (under 13)");
      return id;
    });

    await withServer(storage, async (call) => {
      const got = await call("GET", `/${id}`);
      expect(got.body.data.targetAudience).toBe("Kids (under 13)");
    });
  });

  it("two projects keep independent audiences", async () => {
    const storage = new InMemoryStorageProvider();
    await withServer(storage, async (call) => {
      const a = await call("POST", "", {
        name: "A",
        genre: "Adventure",
        description: "First.",
        targetAudience: "Teens (13-17)",
      });
      const b = await call("POST", "", {
        name: "B",
        genre: "Adventure",
        description: "Second.",
        targetAudience: "Adults (18+)",
      });
      const gotA = await call("GET", `/${a.body.data.id}`);
      const gotB = await call("GET", `/${b.body.data.id}`);
      expect(gotA.body.data.targetAudience).toBe("Teens (13-17)");
      expect(gotB.body.data.targetAudience).toBe("Adults (18+)");
    });
  });
});
