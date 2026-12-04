import { describe, expect, it } from "vitest";
import {
  DurableStorageConflictError,
  InMemoryStorageProvider,
} from "../../platform/storage/StorageProvider";
import {
  StorageGenerationHistoryRepository,
  type GenerationRecord,
} from "./generationHistory.repository";

function record(projectId: string, pipelineId: string, status = "running") {
  return {
    id: `gen-${projectId}`,
    projectId,
    pipelineId,
    status,
    startedAt: 1,
    stagesCompleted: 0,
    stagesTotal: 3,
    failures: 0,
    tokenUsage: 0,
    aiCost: 0,
  } satisfies GenerationRecord;
}

// pipelineId is a routing key, not an ownership proof. Two tenants whose
// runs share a pipelineId must not overwrite or read each other's history.
describe("generation history tenant isolation", () => {
  it("refuses a record from another project that reuses an existing pipelineId", async () => {
    const repo = new StorageGenerationHistoryRepository(
      new InMemoryStorageProvider(),
    );
    await repo.record(record("project-alpha", "pipeline-shared"));

    await expect(
      repo.record(record("project-beta", "pipeline-shared")),
    ).rejects.toBeInstanceOf(DurableStorageConflictError);
    expect(
      repo.getByPipeline("project-alpha", "pipeline-shared")?.projectId,
    ).toBe("project-alpha");
  });

  it("returns no record for a pipelineId that belongs to another project", async () => {
    const repo = new StorageGenerationHistoryRepository(
      new InMemoryStorageProvider(),
    );
    await repo.record(record("project-alpha", "pipeline-only-alpha"));

    // Positive control first: the owner can read its own record, so the
    // foreign-project null below is not a vacuous pass.
    expect(
      repo.getByPipeline("project-alpha", "pipeline-only-alpha")?.projectId,
    ).toBe("project-alpha");
    expect(
      repo.getByPipeline("project-beta", "pipeline-only-alpha"),
    ).toBeNull();
  });

  it("still updates a record for the same project", async () => {
    const repo = new StorageGenerationHistoryRepository(
      new InMemoryStorageProvider(),
    );
    await repo.record(record("project-alpha", "pipeline-own"));
    await repo.record(record("project-alpha", "pipeline-own", "failed"));

    expect(repo.getByPipeline("project-alpha", "pipeline-own")?.status).toBe(
      "failed",
    );
  });
});
