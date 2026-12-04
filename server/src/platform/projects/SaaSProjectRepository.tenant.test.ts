import { describe, expect, it, vi } from "vitest";
import {
  DurableStorageConflictError,
  InMemoryStorageProvider,
} from "../storage/StorageProvider";
import { SaaSProjectRepository } from "./SaaSProjectRepository";

// Project ids are `proj-` plus 40 random bits. A collision with another
// tenant's project must be refused, never resolved by overwriting that record.
describe("SaaSProjectRepository tenant isolation", () => {
  it("refuses to overwrite another owner's project when a project id collides", async () => {
    const storage = new InMemoryStorageProvider();
    const repo = new SaaSProjectRepository(storage);
    const forcedId = "proj-0123456789";
    const original = (repo as any).buildProject.bind(repo);
    const spy = vi
      .spyOn(repo as any, "buildProject")
      .mockImplementation((...args: unknown[]) => ({
        ...original(...args),
        id: forcedId,
      }));

    try {
      await repo.createDurable("owner-alice", "Alice game", "rpg");
      await expect(
        repo.createDurable("owner-bob", "Bob game", "shooter"),
      ).rejects.toBeInstanceOf(DurableStorageConflictError);
      expect(repo.get(forcedId)?.ownerId).toBe("owner-alice");
      expect(repo.get(forcedId)?.name).toBe("Alice game");
    } finally {
      spy.mockRestore();
    }
  });
});
