import http from "node:http";
import type { AddressInfo } from "node:net";
import express, { type Request, type Response } from "express";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { InMemoryStorageProvider } from "../../platform/storage/StorageProvider";
import { buildProductPlanDraft } from "../../productPlan/productPlan";
import { createProductPlanStore } from "../../productPlan/productPlanStore";
import { createProductPlanRouter } from "../productPlan";

// Two projects with two different owners. The access stub identifies the
// caller by the x-user header and returns the same 404 as a missing project.
const OWNERS: Record<string, string> = {
  "proj-a": "user-a",
  "proj-b": "user-b",
  "proj-c": "user-a",
};

const access = {
  requireProjectAccess: async (
    req: Request,
    res: Response,
    projectId: string,
  ) => {
    if (OWNERS[projectId] === req.header("x-user")) return true;
    res.status(404).json({ success: false, error: "Project not found" });
    return false;
  },
};

let server: http.Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(
    "/api/projects",
    createProductPlanRouter({
      access,
      store: createProductPlanStore(new InMemoryStorageProvider()),
      now: () => new Date("2026-12-14T10:00:00.000Z"),
    }),
  );
  server = http.createServer(app);
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/projects`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function call(
  method: string,
  url: string,
  user: string,
  body?: unknown,
): Promise<{ status: number; json: Record<string, any> }> {
  const response = await fetch(`${base}${url}`, {
    method,
    headers: { "x-user": user, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, json: await response.json() };
}

describe("ProductPlan routes", () => {
  it("creates a plan for the owner and returns it with version 1", async () => {
    const res = await call("POST", "/proj-a/product-plan", "user-a", {
      concept: { name: "Crystal Collector" },
    });
    expect(res.status).toBe(201);
    expect(res.json.data.version).toBe(1);
    expect(res.json.data.plan.schemaVersion).toBe("product-plan.v1");
  });

  it("reads back the plan the owner created", async () => {
    const res = await call("GET", "/proj-a/product-plan", "user-a");
    expect(res.status).toBe(200);
    expect(res.json.data.plan.gameName).toBe("Crystal Collector");
  });

  it("returns 404 for another user's project on every method", async () => {
    const get = await call("GET", "/proj-a/product-plan", "user-b");
    const post = await call("POST", "/proj-a/product-plan", "user-b", {
      concept: { name: "Intruder" },
    });
    const put = await call("PUT", "/proj-a/product-plan", "user-b", {
      expectedVersion: 1,
      plan: buildProductPlanDraft({ name: "Intruder" }),
    });
    expect(get.status).toBe(404);
    expect(post.status).toBe(404);
    expect(put.status).toBe(404);
    expect(get.json.error).toBe("Project not found");
  });

  it("returns 200 with null data for an owned project without a plan", async () => {
    const res = await call("GET", "/proj-c/product-plan", "user-a");
    expect(res.status).toBe(200);
    expect(res.json.success).toBe(true);
    expect(res.json.data).toBeNull();
  });

  it("still returns 404 for a project the caller does not own", async () => {
    const res = await call("GET", "/proj-c/product-plan", "user-b");
    expect(res.status).toBe(404);
  });

  it("refreshes the plan from the brief as a new version and clears filled fields", async () => {
    const created = await call("POST", "/proj-c/product-plan", "user-a", {
      concept: { name: "Brief test" },
    });
    expect(created.status).toBe(201);
    const refreshed = await call(
      "POST",
      "/proj-c/product-plan/refresh",
      "user-a",
      {
        expectedVersion: created.json.data.version,
        concept: {
          name: "Brief test",
          genre: "adventure",
          description: "Sbírej krystaly a unikej pastí.",
          targetAudience: "Děti 8–12 let",
          coreLoop: "Sbírat krystaly a unikat pastem",
          mechanics: ["sběr", "pasti"],
          environment: "Jeskyně",
        },
      },
    );
    expect(refreshed.status).toBe(200);
    expect(refreshed.json.data.version).toBe(2);
    const sections = refreshed.json.data.plan.sections as Array<{
      missingFields: string[];
    }>;
    expect(sections.flatMap((section) => section.missingFields)).toEqual([]);
  });

  it("refuses a refresh with a stale expectedVersion with 409", async () => {
    const res = await call("POST", "/proj-c/product-plan/refresh", "user-a", {
      expectedVersion: 1,
      concept: { name: "Stale" },
    });
    expect(res.status).toBe(409);
    expect(res.json.currentVersion).toBe(2);
  });

  it("keeps project B independent of project A", async () => {
    await call("POST", "/proj-b/product-plan", "user-b", {
      concept: { name: "Beta" },
    });
    const own = await call("GET", "/proj-b/product-plan", "user-b");
    expect(own.json.data.plan.gameName).toBe("Beta");

    const crossRead = await call("GET", "/proj-b/product-plan", "user-a");
    expect(crossRead.status).toBe(404);
  });

  it("refuses a second create for the same project with 409", async () => {
    const res = await call("POST", "/proj-a/product-plan", "user-a", {
      concept: { name: "Again" },
    });
    expect(res.status).toBe(409);
  });

  it("updates with the matching expectedVersion and increments the version", async () => {
    const current = await call("GET", "/proj-a/product-plan", "user-a");
    const res = await call("PUT", "/proj-a/product-plan", "user-a", {
      expectedVersion: current.json.data.version,
      plan: buildProductPlanDraft({ name: "Crystal Collector v2" }),
    });
    expect(res.status).toBe(200);
    expect(res.json.data.version).toBe(2);
    expect(res.json.data.plan.gameName).toBe("Crystal Collector v2");
  });

  it("rejects a stale expectedVersion with 409 and reports the current version", async () => {
    const res = await call("PUT", "/proj-a/product-plan", "user-a", {
      expectedVersion: 1,
      plan: buildProductPlanDraft({ name: "stale" }),
    });
    expect(res.status).toBe(409);
    expect(res.json.currentVersion).toBe(2);
    expect(res.json.expectedVersion).toBe(1);
  });

  it("rejects an invalid plan document with 400 and does not change the stored plan", async () => {
    const bad = {
      ...buildProductPlanDraft({ name: "bad" }),
      approvalRequiredFor: "validation",
    };
    const res = await call("PUT", "/proj-a/product-plan", "user-a", {
      expectedVersion: 2,
      plan: bad,
    });
    expect(res.status).toBe(400);
    const after = await call("GET", "/proj-a/product-plan", "user-a");
    expect(after.json.data.plan.gameName).toBe("Crystal Collector v2");
    expect(after.json.data.version).toBe(2);
  });

  it("rejects a non-integer expectedVersion with 400", async () => {
    const res = await call("PUT", "/proj-a/product-plan", "user-a", {
      expectedVersion: "2",
      plan: buildProductPlanDraft({ name: "x" }),
    });
    expect(res.status).toBe(400);
  });

  it("rejects an invalid concept with 400 and stores nothing", async () => {
    const res = await call("POST", "/proj-b/product-plan", "user-b", {
      concept: { name: "" },
    });
    expect(res.status).toBe(400);
  });
});
