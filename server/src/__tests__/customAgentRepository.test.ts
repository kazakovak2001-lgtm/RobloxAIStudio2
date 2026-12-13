import { describe, expect, it } from "vitest";
import {
  CustomAgentLimitError,
  CustomAgentRepository,
  CustomAgentValidationError,
} from "../platform/customAgents/CustomAgentRepository";
import {
  InMemoryStorageProvider,
  type DurableMutation,
} from "../platform/storage/StorageProvider";
import { UserRepository } from "../platform/users";
import type { AccountTier } from "../platform/users/UserTypes";

const valid = {
  name: "  Quest Designer  ",
  role: "game-design",
  promptTemplate: "  Design quests.  ",
  pipelinePosition: "design" as const,
  capabilities: ["game-design", "planning"] as ["game-design", "planning"],
};

async function world(tiers: Record<string, AccountTier> = {}) {
  const storage = new InMemoryStorageProvider();
  const users = new UserRepository(storage);
  const ids: Record<string, string> = {};
  for (const [name, tier] of Object.entries(tiers)) {
    const created = await users.createDurable({
      email: `${name}@example.com`,
      displayName: name,
      tier,
    });
    ids[name] = created.id;
  }
  return { storage, repo: new CustomAgentRepository(storage), ids };
}

describe("CustomAgentRepository ownership", () => {
  it("never serves, changes or deletes another user's agent", async () => {
    const { repo, ids } = await world({ alice: "pro", bob: "pro" });
    const agent = await repo.createDurable(ids.alice, valid);

    expect(repo.getById(ids.alice, agent.id)).toMatchObject({ id: agent.id });
    expect(repo.getById(ids.bob, agent.id)).toBeNull();
    expect(
      await repo.updateDurable(ids.bob, agent.id, { name: "Stolen" }),
    ).toBeNull();
    expect(await repo.deleteDurable(ids.bob, agent.id)).toBe(false);

    expect(repo.getById(ids.alice, agent.id)?.name).toBe("Quest Designer");
    expect(repo.getByUser(ids.bob)).toEqual([]);
    expect(repo.getByUser(ids.alice)).toHaveLength(1);
  });

  it("keys records by owner, so equal agent ids of two users cannot collide", async () => {
    const { storage, repo, ids } = await world({ alice: "pro", bob: "pro" });
    const alices = repo.prepareCreate(ids.alice, valid);
    const bobs = repo.prepareCreate(ids.bob, valid);
    expect(alices.mutation.operation === "set" && alices.mutation.id).toBe(
      `${ids.alice}:${alices.agent.id}`,
    );
    expect(bobs.mutation.operation === "set" && bobs.mutation.id).toBe(
      `${ids.bob}:${bobs.agent.id}`,
    );

    // Same agent id under two owners lives in two records.
    const sharedId = "agent-shared";
    const batch: DurableMutation[] = [ids.alice, ids.bob].map((owner) => ({
      operation: "set" as const,
      collection: "custom_agents",
      id: `${owner}:${sharedId}`,
      data: { ...alices.agent, id: sharedId, createdBy: owner },
      requireAbsent: true,
    }));
    await storage.applyDurableBatch(batch);
    expect(repo.getById(ids.alice, sharedId)?.createdBy).toBe(ids.alice);
    expect(repo.getById(ids.bob, sharedId)?.createdBy).toBe(ids.bob);
  });

  it("does not serve a record written under another user's key", async () => {
    const { storage, repo, ids } = await world({ alice: "pro", bob: "pro" });
    const planted = repo.prepareCreate(ids.bob, valid).agent;
    await storage.applyDurableBatch([
      {
        operation: "set",
        collection: "custom_agents",
        id: `${ids.alice}:${planted.id}`,
        data: planted,
      },
    ]);
    expect(repo.getById(ids.alice, planted.id)).toBeNull();
  });

  it("refuses ids that could forge a composite key", async () => {
    const { repo, ids } = await world({ alice: "pro" });
    const agent = await repo.createDurable(ids.alice, valid);
    expect(repo.getById(`${ids.alice}:x`, agent.id)).toBeNull();
    expect(repo.getById(ids.alice, `${agent.id}:x`)).toBeNull();
    expect(repo.getById("", agent.id)).toBeNull();
    expect(repo.getByUser("")).toEqual([]);
    expect(() => repo.prepareCreate("a:b", valid)).toThrow(
      CustomAgentValidationError,
    );
  });

  it("finds a pipeline position only among the owner's agents", async () => {
    const { repo, ids } = await world({ alice: "pro", bob: "pro" });
    const agent = await repo.createDurable(ids.alice, valid);
    expect(repo.getByPipelinePosition(ids.alice, "design")?.id).toBe(agent.id);
    expect(repo.getByPipelinePosition(ids.bob, "design")).toBeUndefined();
  });
});

describe("CustomAgentRepository tier limits", () => {
  it("lets starter users create two and refuses the third", async () => {
    const { repo, ids } = await world({ sam: "starter" });
    await repo.createDurable(ids.sam, valid);
    await repo.createDurable(ids.sam, valid);
    await expect(repo.createDurable(ids.sam, valid)).rejects.toThrow(
      CustomAgentLimitError,
    );
    expect(repo.countByUser(ids.sam)).toBe(2);
  });

  it("refuses the free tier, which has none", async () => {
    const { repo, ids } = await world({ fran: "free" });
    expect(repo.checkTierLimits(ids.fran)).toEqual({
      allowed: false,
      reason: "Custom agents not available in this plan",
    });
    await expect(repo.createDurable(ids.fran, valid)).rejects.toThrow(
      CustomAgentLimitError,
    );
  });

  it("allows an unlimited tier beyond any cap", async () => {
    const { repo, ids } = await world({ eve: "enterprise" });
    for (let i = 0; i < 7; i += 1) await repo.createDurable(ids.eve, valid);
    expect(repo.checkTierLimits(ids.eve).allowed).toBe(true);
    expect(repo.countByUser(ids.eve)).toBe(7);
  });

  it("counts only the user's own agents against their limit", async () => {
    const { repo, ids } = await world({ a: "starter", b: "starter" });
    await repo.createDurable(ids.a, valid);
    await repo.createDurable(ids.a, valid);
    expect(repo.checkTierLimits(ids.b).allowed).toBe(true);
  });

  it("refuses an unknown user and a user object that is not the caller", async () => {
    const { storage, repo, ids } = await world({ amy: "pro" });
    expect(repo.checkTierLimits("nobody").allowed).toBe(false);
    const other = storage.get<{ id: string }>("users", ids.amy)!;
    expect(repo.checkTierLimits("someone-else", other as never).allowed).toBe(
      false,
    );
  });
});

describe("CustomAgentRepository validation", () => {
  it("trims, validates and persists nothing for a rejected input", async () => {
    const { storage, repo, ids } = await world({ pat: "pro" });
    const created = await repo.createDurable(ids.pat, valid);
    expect(created.name).toBe("Quest Designer");
    expect(created.promptTemplate).toBe("Design quests.");

    const before = storage.list("custom_agents").length;
    const bad: Array<[string, Record<string, unknown>]> = [
      ["empty name", { ...valid, name: "   " }],
      ["long name", { ...valid, name: "x".repeat(81) }],
      ["non-string role", { ...valid, role: 7 }],
      ["unknown position", { ...valid, pipelinePosition: "everywhere" }],
      ["unknown capability", { ...valid, capabilities: ["hack-the-planet"] }],
      ["capabilities not an array", { ...valid, capabilities: "planning" }],
      ["long prompt", { ...valid, promptTemplate: "x".repeat(8001) }],
    ];
    for (const [label, input] of bad) {
      await expect(
        repo.createDurable(ids.pat, input as never),
        label,
      ).rejects.toThrow(CustomAgentValidationError);
    }
    expect(storage.list("custom_agents")).toHaveLength(before);
  });

  it("de-duplicates capabilities and validates updates the same way", async () => {
    const { repo, ids } = await world({ pat: "pro" });
    const agent = await repo.createDurable(ids.pat, {
      ...valid,
      capabilities: ["planning", "planning", "game-design"] as never,
    });
    expect(agent.capabilities).toEqual(["planning", "game-design"]);

    await expect(
      repo.updateDurable(ids.pat, agent.id, {
        pipelinePosition: "nope" as never,
      }),
    ).rejects.toThrow(CustomAgentValidationError);
    expect(repo.getById(ids.pat, agent.id)?.pipelinePosition).toBe("design");
  });
});

describe("CustomAgentRepository updates and deletes", () => {
  it("applies a partial update and keeps the rest", async () => {
    const { repo, ids } = await world({ pat: "pro" });
    const agent = await repo.createDurable(ids.pat, valid);
    const updated = await repo.updateDurable(ids.pat, agent.id, {
      role: "narrative",
    });
    expect(updated).toMatchObject({
      id: agent.id,
      role: "narrative",
      name: "Quest Designer",
      createdBy: ids.pat,
    });
    expect(updated?.updatedAt >= agent.updatedAt).toBe(true);
  });

  it("does not lose a concurrent change: the second writer fails", async () => {
    const { storage, repo, ids } = await world({ pat: "pro" });
    const agent = await repo.createDurable(ids.pat, valid);

    // A competing write lands between this writer's read and its write.
    const originalApply = storage.applyDurableBatch.bind(storage);
    let interleaved = false;
    storage.applyDurableBatch = async (mutations) => {
      if (!interleaved) {
        interleaved = true;
        // A competing write changes the record before this batch is applied.
        await originalApply([
          {
            operation: "set",
            collection: "custom_agents",
            id: `${ids.pat}:${agent.id}`,
            data: { ...agent, name: "Competing" },
          },
        ]);
      }
      return originalApply(mutations);
    };
    await expect(
      repo.updateDurable(ids.pat, agent.id, { name: "First" }),
    ).rejects.toThrow();
    expect(repo.getById(ids.pat, agent.id)?.name).toBe("Competing");
  });

  it("deletes only the owner's record", async () => {
    const { repo, ids } = await world({ a: "pro", b: "pro" });
    const mine = await repo.createDurable(ids.a, valid);
    const theirs = await repo.createDurable(ids.b, valid);
    expect(await repo.deleteDurable(ids.a, mine.id)).toBe(true);
    expect(await repo.deleteDurable(ids.a, mine.id)).toBe(false);
    expect(repo.getById(ids.b, theirs.id)).not.toBeNull();
  });

  it("generates unguessable, distinct ids", async () => {
    const { repo, ids } = await world({ pat: "enterprise" });
    const seen = new Set<string>();
    for (let i = 0; i < 25; i += 1) {
      const agent = await repo.createDurable(ids.pat, valid);
      expect(agent.id).toMatch(/^agent-[0-9a-f]{16}$/);
      seen.add(agent.id);
    }
    expect(seen.size).toBe(25);
  });
});
