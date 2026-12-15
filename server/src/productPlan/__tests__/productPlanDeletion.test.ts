import { describe, expect, it } from "vitest";
import { ProjectDeletionCoordinator } from "../../platform/projects/ProjectDeletionCoordinator";
import { InMemoryStorageProvider } from "../../platform/storage/StorageProvider";
import { buildProductPlanDraft } from "../productPlan";
import { createProductPlanStore } from "../productPlanStore";

const NOW = new Date("2026-12-15T09:00:00.000Z");

async function seedProject(storage: InMemoryStorageProvider, id: string) {
  await storage.applyDurableBatch([
    { operation: "set", collection: "projects", id, data: { id } },
  ]);
}

describe("ProductPlan project deletion", () => {
  it("removes the project's plan together with the project", async () => {
    const storage = new InMemoryStorageProvider();
    const plans = createProductPlanStore(storage);
    await seedProject(storage, "proj-a");
    await plans.create("proj-a", buildProductPlanDraft({ name: "Alpha" }), NOW);

    const coordinator = new ProjectDeletionCoordinator(storage, [plans]);
    expect(await coordinator.deleteProject("proj-a")).toBe(true);

    expect(storage.get("projects", "proj-a")).toBeNull();
    expect(plans.get("proj-a")).toBeNull();
  });

  it("leaves another project's plan untouched", async () => {
    const storage = new InMemoryStorageProvider();
    const plans = createProductPlanStore(storage);
    await seedProject(storage, "proj-a");
    await seedProject(storage, "proj-b");
    await plans.create("proj-a", buildProductPlanDraft({ name: "Alpha" }), NOW);
    await plans.create("proj-b", buildProductPlanDraft({ name: "Beta" }), NOW);

    await new ProjectDeletionCoordinator(storage, [plans]).deleteProject(
      "proj-a",
    );

    expect(plans.get("proj-b")?.plan.gameName).toBe("Beta");
  });

  it("does not delete a foreign plan stored under the project's key", async () => {
    const storage = new InMemoryStorageProvider();
    const plans = createProductPlanStore(storage);
    await seedProject(storage, "proj-a");
    // A record that names another project must not be erased by proj-a's deletion.
    await storage.applyDurableBatch([
      {
        operation: "set",
        collection: "productPlans",
        id: "proj-a:product-plan",
        data: {
          projectId: "proj-b",
          version: 1,
          createdAt: NOW.toISOString(),
          updatedAt: NOW.toISOString(),
          plan: buildProductPlanDraft({ name: "Foreign" }),
        },
      },
    ]);

    expect(plans.prepareProjectDeletion("proj-a")).toEqual([]);
  });

  it("prepares no mutation when the project has no plan", () => {
    const plans = createProductPlanStore(new InMemoryStorageProvider());
    expect(plans.prepareProjectDeletion("proj-a")).toEqual([]);
  });
});
