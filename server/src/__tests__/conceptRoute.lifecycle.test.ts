/**
 * Route integration tests for the concept/experience API.
 *
 * Drives the real `createConceptRouter` over HTTP. The agent registry is a
 * controllable fake, so each test decides when an agent finishes, fails, or
 * honours its abort signal. Covers the artifact review endpoints, pause and
 * resume, cancel (cancelling, then cancelled), retry, invalid transitions,
 * and a concurrent start for the same concept.
 */

import express from "express";
import type { Server } from "node:http";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createConceptRouter } from "../routes/concept";
import type { AgentRegistry } from "../agents/core/AgentRegistry";
import type { GenerationHistoryRepository } from "../projects/repository/generationHistory.repository";
import type { ProjectAccessControl } from "../routes/projects";
import { currentExecutionSignal } from "../core/runtime/executionSignal";

const OWNER = { token: "token-owner", userId: "user-owner" };
const DIRECT_PROJECT = "proj-direct";
const OTHER_PROJECT = "proj-direct-b";
const DIRECT_PROJECTS = new Set([DIRECT_PROJECT, OTHER_PROJECT]);

let server: Server | undefined;
let base = "";
const releases: Array<() => void> = [];

beforeEach(() => {
  behaviour = async (agent) => okOutput(agent);
});

afterEach(async () => {
  for (const release of releases.splice(0)) release();
  server?.closeAllConnections();
  await new Promise<void>(
    (resolve) => server?.close(() => resolve()) ?? resolve(),
  );
  server = undefined;
});

type Behaviour = (
  agent: string,
  signal: AbortSignal | undefined,
) => Promise<Record<string, unknown>>;

const okOutput = (agent: string) => ({ [`${agent}_result`]: true });

/** Agents finish at once unless a test overrides this. */
let behaviour: Behaviour = async (agent) => okOutput(agent);

function fakeAgentRegistry(): AgentRegistry {
  return {
    executeAgent: (agent: string) => behaviour(agent, currentExecutionSignal()),
  } as unknown as AgentRegistry;
}

function fakeGenerationHistory(): GenerationHistoryRepository {
  return {
    record: async () => {},
    getByProject: () => [],
    getByPipeline: () => null,
    getAll: () => [],
  };
}

function fakeAccess(): ProjectAccessControl {
  return {
    getRequestUserId: async (req) =>
      req.headers.authorization === `Bearer ${OWNER.token}`
        ? OWNER.userId
        : null,
    requireAuthenticatedUser: async (req, res) => {
      if (req.headers.authorization === `Bearer ${OWNER.token}`) {
        return OWNER.userId;
      }
      res
        .status(401)
        .json({ success: false, error: "Authentication required" });
      return null;
    },
    // One direct-generation project is accessible; every other is denied.
    requireProjectAccess: async (_req, res, projectId) => {
      if (DIRECT_PROJECTS.has(projectId)) return true;
      res.status(404).json({ success: false, error: "Pipeline not found" });
      return false;
    },
    hasProjectAccess: async (_req, projectId) => DIRECT_PROJECTS.has(projectId),
  } as unknown as ProjectAccessControl;
}

async function startServer(): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use(
    "/api/concept",
    createConceptRouter(
      fakeAgentRegistry(),
      fakeGenerationHistory(),
      fakeAccess(),
    ),
  );
  server = app.listen(0);
  await new Promise<void>((resolve) => server?.once("listening", resolve));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected a TCP test server");
  }
  base = `http://127.0.0.1:${address.port}`;
}

async function call(method: string, path: string, body?: unknown) {
  const response = await fetch(`${base}/api/concept${path}`, {
    method,
    headers: {
      authorization: `Bearer ${OWNER.token}`,
      "content-type": "application/json",
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return {
    status: response.status,
    body: (await response.json()) as Record<string, unknown>,
  };
}

/** Creates a concept owned by the test user and starts its experience run. */
async function startRun(): Promise<string> {
  const concept = await call("POST", "/generate", {
    gameDescription: "A cozy farming adventure with friends",
  });
  const conceptId = (concept.body.data as { conceptId: string }).conceptId;
  const run = await call("POST", "/experience/generate", { conceptId });
  expect(run.status).toBe(200);
  return (run.body.data as { pipelineId: string }).pipelineId;
}

/**
 * Starts a run through /experience/generate-direct, which returns as soon as
 * the run is accepted. Needed when a test holds an agent open: the concept
 * route /experience/generate awaits the whole run.
 */
async function startDirect(projectId = DIRECT_PROJECT): Promise<string> {
  const run = await call("POST", "/experience/generate-direct", {
    projectId,
  });
  expect(run.status).toBe(200);
  return (run.body.data as { pipelineId: string }).pipelineId;
}

async function statusOf(pipelineId: string): Promise<string> {
  const res = await call("GET", `/experience/status/${pipelineId}`);
  return (res.body.data as { status: string }).status;
}

/** Polls until the run reaches one of the given statuses. */
async function waitForStatus(
  pipelineId: string,
  statuses: string[],
): Promise<string> {
  const deadline = Date.now() + 3000;
  let last = "";
  while (Date.now() < deadline) {
    last = await statusOf(pipelineId);
    if (statuses.includes(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`status ${last} never reached ${statuses.join("|")}`);
}

function gate() {
  let open: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  releases.push(() => open());
  return { wait, open };
}

describe("concept route: artifact review", () => {
  it("approves, rejects, comments on and edits an artifact; rejects bad input and unknown ids", async () => {
    await startServer();
    const pipelineId = await startRun();
    expect(await waitForStatus(pipelineId, ["completed"])).toBe("completed");

    const list = await call("GET", `/experience/${pipelineId}/artifacts`);
    const artifacts = list.body.data as Array<{ id: string }>;
    expect(artifacts.length).toBeGreaterThan(0);
    const [first, second] = artifacts;

    const approved = await call(
      "POST",
      `/experience/artifact/${first.id}/approve`,
      { reviewedBy: "reviewer" },
    );
    expect(approved.status).toBe(200);
    expect(approved.body.data).toMatchObject({
      id: first.id,
      reviewStatus: "approved",
    });

    const rejected = await call(
      "POST",
      `/experience/artifact/${second.id}/reject`,
      { reviewedBy: "reviewer", comment: "needs work" },
    );
    expect(rejected.status).toBe(200);
    expect(rejected.body.data).toMatchObject({ reviewStatus: "rejected" });

    const noComment = await call(
      "POST",
      `/experience/artifact/${first.id}/comment`,
      { reviewedBy: "reviewer" },
    );
    expect(noComment.status).toBe(400);
    const comment = await call(
      "POST",
      `/experience/artifact/${first.id}/comment`,
      { reviewedBy: "reviewer", comment: "looks right" },
    );
    expect(comment.status).toBe(200);
    expect(comment.body.data).toMatchObject({ reviewComment: "looks right" });

    const noContent = await call(
      "POST",
      `/experience/artifact/${first.id}/edit`,
      { editedBy: "reviewer" },
    );
    expect(noContent.status).toBe(400);
    const edited = await call("POST", `/experience/artifact/${first.id}/edit`, {
      content: { edited: true },
      editedBy: "reviewer",
    });
    expect(edited.status).toBe(200);
    expect(edited.body.data).toHaveProperty("sizeBytes");

    const missing = await call(
      "POST",
      "/experience/artifact/no-such-artifact/approve",
      { reviewedBy: "reviewer" },
    );
    expect(missing.status).toBe(404);
  });
});

describe("concept route: pause, resume and retry", () => {
  it("pauses a running run, resumes it to completion, and refuses pause once it has ended", async () => {
    await startServer();
    const hold = gate();
    behaviour = async (agent) => {
      if (agent === "requirements") await hold.wait;
      return okOutput(agent);
    };
    const pipelineId = await startDirect();
    await waitForStatus(pipelineId, ["running"]);

    const paused = await call("POST", `/experience/${pipelineId}/pause`);
    expect(paused.status).toBe(200);
    hold.open();
    expect(await waitForStatus(pipelineId, ["paused"])).toBe("paused");

    const resumed = await call("POST", `/experience/${pipelineId}/resume`);
    expect(resumed.status).toBe(200);
    expect(resumed.body.data).toMatchObject({ status: "completed" });

    const late = await call("POST", `/experience/${pipelineId}/pause`);
    expect(late.status).toBe(400);
  });

  it("refuses resume on a run that is not paused", async () => {
    await startServer();
    const hold = gate();
    behaviour = async (agent) => {
      if (agent === "requirements") await hold.wait;
      return okOutput(agent);
    };
    const pipelineId = await startDirect();
    await waitForStatus(pipelineId, ["running"]);
    const resume = await call("POST", `/experience/${pipelineId}/resume`);
    expect(resume.status).toBe(400);
    hold.open();
  });

  it("retries a failed run and refuses retry on a run that has not failed", async () => {
    await startServer();
    let failOnce = true;
    behaviour = async (agent) => {
      if (agent === "asset_planner" && failOnce) {
        failOnce = false;
        throw new Error("transient");
      }
      return okOutput(agent);
    };
    const pipelineId = await startRun();
    expect(await waitForStatus(pipelineId, ["failed"])).toBe("failed");

    const retried = await call("POST", `/experience/${pipelineId}/retry`);
    expect(retried.status).toBe(200);
    expect(retried.body.data).toMatchObject({ status: "completed" });

    const again = await call("POST", `/experience/${pipelineId}/retry`);
    expect(again.status).toBe(400);
  });
});

describe("concept route: cancel", () => {
  it("cancel on a running run reports cancelling, then cancelled; a repeated cancel is accepted while cancelling and refused once cancelled", async () => {
    await startServer();
    // This agent ignores its abort signal, so the run stays cancelling until
    // it is released. That lets the test observe the intermediate state.
    const hold = gate();
    behaviour = async (agent) => {
      if (agent === "requirements") await hold.wait;
      return okOutput(agent);
    };
    const pipelineId = await startDirect();
    await waitForStatus(pipelineId, ["running"]);

    const first = await call("POST", `/experience/${pipelineId}/cancel`);
    expect(first.status).toBe(200);
    expect(first.body.data).toMatchObject({ status: "cancelling" });

    const repeated = await call("POST", `/experience/${pipelineId}/cancel`);
    expect(repeated.status).toBe(200);
    expect(await statusOf(pipelineId)).toBe("cancelling");

    hold.open();
    expect(await waitForStatus(pipelineId, ["cancelled"])).toBe("cancelled");

    const refused = await call("POST", `/experience/${pipelineId}/cancel`);
    expect(refused.status).toBe(400);
  });

  it("an abort-aware agent is interrupted: the run ends cancelled, not failed", async () => {
    await startServer();
    behaviour = (agent, signal) => {
      if (agent !== "requirements") return Promise.resolve(okOutput(agent));
      return new Promise((_resolve, reject) => {
        signal?.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
        );
      });
    };
    const pipelineId = await startDirect();
    await waitForStatus(pipelineId, ["running"]);
    expect(
      (await call("POST", `/experience/${pipelineId}/cancel`)).status,
    ).toBe(200);
    expect(await waitForStatus(pipelineId, ["cancelled"])).toBe("cancelled");
  });
});

describe("concept route: invalid requests and concurrency", () => {
  it("returns 404 for unknown pipelines and 400 for transitions the run cannot take", async () => {
    await startServer();
    // The :pipelineId guard answers 404 for an unknown id on every route.
    expect((await call("GET", "/experience/status/nope")).status).toBe(404);
    expect((await call("POST", "/experience/nope/resume")).status).toBe(404);
    expect((await call("POST", "/experience/nope/retry")).status).toBe(404);
    expect((await call("POST", "/experience/nope/pause")).status).toBe(404);
    expect((await call("POST", "/experience/nope/cancel")).status).toBe(404);
  });

  it("a second start for the same project while its run is live returns the same pipeline", async () => {
    await startServer();
    const hold = gate();
    behaviour = async (agent) => {
      if (agent === "requirements") await hold.wait;
      return okOutput(agent);
    };
    const first = await startDirect();
    await waitForStatus(first, ["running"]);
    const second = await call("POST", "/experience/generate-direct", {
      projectId: DIRECT_PROJECT,
    });
    expect((second.body.data as { pipelineId: string }).pipelineId).toBe(first);
    hold.open();
    await waitForStatus(first, ["completed"]);
  });
});

describe("concept route: repeated and concurrent lifecycle requests", () => {
  it("a repeated pause on a running run is accepted both times and leaves one paused run", async () => {
    await startServer();
    const hold = gate();
    behaviour = async (agent) => {
      if (agent === "requirements") await hold.wait;
      return okOutput(agent);
    };
    const pipelineId = await startDirect();
    await waitForStatus(pipelineId, ["running"]);
    expect((await call("POST", `/experience/${pipelineId}/pause`)).status).toBe(
      200,
    );
    expect((await call("POST", `/experience/${pipelineId}/pause`)).status).toBe(
      200,
    );
    hold.open();
    expect(await waitForStatus(pipelineId, ["paused"])).toBe("paused");
    const resumed = await call("POST", `/experience/${pipelineId}/resume`);
    expect(resumed.body.data).toMatchObject({ status: "completed" });
  });

  it("two projects run at once; cancelling one leaves the other complete and its artifacts intact", async () => {
    await startServer();
    behaviour = (agent, signal) => {
      if (agent !== "requirements") return Promise.resolve(okOutput(agent));
      return new Promise((resolve, reject) => {
        const onAbort = () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        signal?.addEventListener("abort", onAbort);
        releases.push(() => resolve(okOutput(agent)));
      });
    };
    const runA = await startDirect(DIRECT_PROJECT);
    const runB = await startDirect(OTHER_PROJECT);
    await waitForStatus(runA, ["running"]);
    await waitForStatus(runB, ["running"]);

    expect((await call("POST", `/experience/${runA}/cancel`)).status).toBe(200);
    expect(await waitForStatus(runA, ["cancelled"])).toBe("cancelled");

    // Release B's requirements agent (A's is already aborted).
    for (const release of releases.splice(0)) release();
    expect(await waitForStatus(runB, ["completed"])).toBe("completed");

    const artifactsB = await call("GET", `/experience/${runB}/artifacts`);
    expect((artifactsB.body.data as unknown[]).length).toBeGreaterThan(0);
    const artifactsA = await call("GET", `/experience/${runA}/artifacts`);
    for (const artifact of artifactsA.body.data as Array<{
      pipelineId: string;
    }>) {
      expect(artifact.pipelineId).toBe(runA);
    }
  });

  it("a completed run's artifacts and audit trail belong to that run and agree with its state", async () => {
    await startServer();
    const pipelineId = await startRun();
    expect(await waitForStatus(pipelineId, ["completed"])).toBe("completed");

    const artifacts = (await call("GET", `/experience/${pipelineId}/artifacts`))
      .body.data as Array<{ id: string; pipelineId: string }>;
    expect(artifacts.length).toBeGreaterThan(0);
    for (const artifact of artifacts) {
      expect(artifact.pipelineId).toBe(pipelineId);
      const byId = await call("GET", `/experience/artifact/${artifact.id}`);
      expect((byId.body.data as { pipelineId: string }).pipelineId).toBe(
        pipelineId,
      );
    }

    const audit = await call("GET", `/experience/${pipelineId}/audit`);
    expect(audit.status).toBe(200);
    const auditText = JSON.stringify(audit.body.data);
    expect(auditText).toContain("pipeline.started");
    expect(auditText).toContain("pipeline.completed");

    const review = await call("GET", `/experience/${pipelineId}/review`);
    expect(review.status).toBe(200);
  });
});

/** The saved output of one stage, read from the status route. */
async function stageOutput(
  pipelineId: string,
  stage: string,
): Promise<Record<string, unknown> | undefined> {
  const res = await call("GET", `/experience/status/${pipelineId}`);
  const stages = (
    res.body.data as {
      stages: Array<{ name: string; output?: Record<string, unknown> }>;
    }
  ).stages;
  return stages.find((entry) => entry.name === stage)?.output;
}

/** The status of one named check in a validation report. */
function checkStatus(
  report: Record<string, unknown> | undefined,
  id: string,
): string | undefined {
  const checks = (report?.checks ?? []) as Array<{
    id: string;
    status: string;
  }>;
  return checks.find((check) => check.id === id)?.status;
}

describe("concept route: validation reads the Lua stage's saved output", () => {
  it("a retried run still reports the Lua of the completed stage", async () => {
    await startServer();
    // Retry runs the remaining stages with the Lua stage already completed.
    // The validation report must still see that Lua, not only the context of
    // the retry, which holds none of it.
    const readable = {
      scripts: [
        {
          path: "ServerScriptService/Orb.server.lua",
          content: "print('orb')",
        },
      ],
    };
    let uiCalls = 0;
    behaviour = async (agent) => {
      if (agent === "lua_generator") return readable;
      if (agent === "ui_generator") {
        uiCalls += 1;
        // Fails after the Lua stage, so the Lua stage is completed on retry.
        if (uiCalls === 1) throw new Error("transient");
      }
      return okOutput(agent);
    };
    const pipelineId = await startRun();
    expect(await waitForStatus(pipelineId, ["failed"])).toBe("failed");

    const retried = await call("POST", `/experience/${pipelineId}/retry`);
    expect(retried.body.data).toMatchObject({ status: "completed" });

    const validation = await stageOutput(pipelineId, "VALIDATION");
    expect(validation?._passthrough).toBeUndefined();
    expect(checkStatus(validation, "lua-generated")).toBe("passed");
  });

  it("separates Lua it could not read from Lua that was never produced", async () => {
    await startServer();
    behaviour = async (agent) =>
      agent === "lua_generator" ? { scripts: "not an array" } : okOutput(agent);
    const pipelineId = await startDirect();
    expect(await waitForStatus(pipelineId, ["completed"])).toBe("completed");

    const validation = await stageOutput(pipelineId, "VALIDATION");
    // The stage did produce output, so the report does not say "no Lua".
    expect(checkStatus(validation, "lua-generated")).toBe("passed");
    expect(checkStatus(validation, "lua-playable")).toBe("failed");
    expect(validation?.passed).toBe(false);
    const playable = (
      validation?.checks as Array<{
        id: string;
        details: string[];
      }>
    ).find((check) => check.id === "lua-playable");
    expect(playable?.details.length).toBeGreaterThan(0);
  });
});
