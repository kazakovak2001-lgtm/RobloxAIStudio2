import { describe, expect, it } from "vitest";
import { InMemoryStorageProvider } from "../../platform/storage/StorageProvider";
import { buildProductPlanDraft } from "../productPlan";
import {
  PRODUCT_PLAN_COLLECTION,
  ProductPlanConflictError,
  ProductPlanVersionError,
  createProductPlanStore,
  productPlanKey,
} from "../productPlanStore";
import {
  validateGameConcept,
  validateProductPlanDocument,
} from "../productPlanValidation";

const NOW = new Date("2026-12-14T10:00:00.000Z");
const LATER = new Date("2026-12-14T11:00:00.000Z");

describe("productPlanStore — tenant isolation between two projects", () => {
  it("keeps the plans of two projects apart", async () => {
    const storage = new InMemoryStorageProvider();
    const store = createProductPlanStore(storage);

    await store.create("proj-a", buildProductPlanDraft({ name: "Alpha" }), NOW);
    await store.create("proj-b", buildProductPlanDraft({ name: "Beta" }), NOW);

    expect(store.get("proj-a")?.plan.gameName).toBe("Alpha");
    expect(store.get("proj-b")?.plan.gameName).toBe("Beta");
    expect(store.get("proj-a")?.projectId).toBe("proj-a");
  });

  it("does not let an update to one project change the other", async () => {
    const storage = new InMemoryStorageProvider();
    const store = createProductPlanStore(storage);
    await store.create("proj-a", buildProductPlanDraft({ name: "Alpha" }), NOW);
    await store.create("proj-b", buildProductPlanDraft({ name: "Beta" }), NOW);

    await store.update(
      "proj-a",
      1,
      buildProductPlanDraft({ name: "Alpha changed" }),
      LATER,
    );

    expect(store.get("proj-a")?.plan.gameName).toBe("Alpha changed");
    expect(store.get("proj-b")?.plan.gameName).toBe("Beta");
    expect(store.get("proj-b")?.version).toBe(1);
  });

  it("returns null for a project with no plan, even when another has one", async () => {
    const store = createProductPlanStore(new InMemoryStorageProvider());
    await store.create("proj-a", buildProductPlanDraft({ name: "Alpha" }), NOW);
    expect(store.get("proj-b")).toBeNull();
  });

  it("fails closed when a stored record names a different project", async () => {
    const storage = new InMemoryStorageProvider();
    const store = createProductPlanStore(storage);
    // Simulate a corrupted or foreign record stored under proj-a's key.
    await storage.applyDurableBatch([
      {
        operation: "set",
        collection: PRODUCT_PLAN_COLLECTION,
        id: productPlanKey("proj-a"),
        data: {
          projectId: "proj-b",
          version: 1,
          createdAt: NOW.toISOString(),
          updatedAt: NOW.toISOString(),
          plan: buildProductPlanDraft({ name: "Foreign" }),
        },
      },
    ]);
    expect(store.get("proj-a")).toBeNull();
  });

  it("uses a composite key per project", () => {
    expect(productPlanKey("proj-a")).toBe("proj-a:product-plan");
    expect(productPlanKey("proj-a")).not.toBe(productPlanKey("proj-b"));
  });
});

describe("productPlanStore — persistence and safe writes", () => {
  it("reads the saved plan through a fresh store over the same storage", async () => {
    const storage = new InMemoryStorageProvider();
    await createProductPlanStore(storage).create(
      "proj-a",
      buildProductPlanDraft({ name: "Alpha" }),
      NOW,
    );

    // A new store instance has no in-process state; the record must come
    // from durable storage.
    const reloaded = createProductPlanStore(storage).get("proj-a");
    expect(reloaded?.plan.gameName).toBe("Alpha");
    expect(reloaded?.createdAt).toBe(NOW.toISOString());
  });

  it("refuses a second create for the same project", async () => {
    const store = createProductPlanStore(new InMemoryStorageProvider());
    await store.create("proj-a", buildProductPlanDraft({ name: "Alpha" }), NOW);
    await expect(
      store.create("proj-a", buildProductPlanDraft({ name: "Again" }), LATER),
    ).rejects.toBeInstanceOf(ProductPlanConflictError);
    expect(store.get("proj-a")?.plan.gameName).toBe("Alpha");
  });

  it("increments the version on each successful update", async () => {
    const store = createProductPlanStore(new InMemoryStorageProvider());
    await store.create("proj-a", buildProductPlanDraft({ name: "Alpha" }), NOW);
    const second = await store.update(
      "proj-a",
      1,
      buildProductPlanDraft({ name: "v2" }),
      LATER,
    );
    expect(second?.version).toBe(2);
    expect(second?.createdAt).toBe(NOW.toISOString());
    expect(second?.updatedAt).toBe(LATER.toISOString());
  });

  it("rejects a stale update instead of overwriting a newer version", async () => {
    const store = createProductPlanStore(new InMemoryStorageProvider());
    await store.create("proj-a", buildProductPlanDraft({ name: "Alpha" }), NOW);
    await store.update(
      "proj-a",
      1,
      buildProductPlanDraft({ name: "v2" }),
      LATER,
    );

    await expect(
      store.update(
        "proj-a",
        1,
        buildProductPlanDraft({ name: "stale" }),
        LATER,
      ),
    ).rejects.toBeInstanceOf(ProductPlanVersionError);
    expect(store.get("proj-a")?.plan.gameName).toBe("v2");
    expect(store.get("proj-a")?.version).toBe(2);
  });

  it("returns null when updating a project that has no plan", async () => {
    const store = createProductPlanStore(new InMemoryStorageProvider());
    const result = await store.update(
      "proj-a",
      1,
      buildProductPlanDraft({ name: "x" }),
      NOW,
    );
    expect(result).toBeNull();
  });
});

describe("validateProductPlanDocument (product-plan.v1)", () => {
  const valid = () =>
    JSON.parse(JSON.stringify(buildProductPlanDraft({ name: "Alpha" })));

  it("accepts a document produced by the builder", () => {
    expect(validateProductPlanDocument(valid()).ok).toBe(true);
  });

  it("pins the literal schema version", () => {
    const doc = { ...valid(), schemaVersion: "product-plan.v2" };
    const result = validateProductPlanDocument(doc);
    expect(result.ok).toBe(false);
  });

  it("rejects unknown top-level keys instead of dropping them", () => {
    const result = validateProductPlanDocument({ ...valid(), extra: true });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.join(" ")).toContain("extra");
  });

  it("rejects a reordered or altered stage order", () => {
    const doc = valid();
    doc.stageOrder = [...doc.stageOrder].reverse();
    expect(validateProductPlanDocument(doc).ok).toBe(false);
  });

  it("rejects an unknown section and a duplicated section", () => {
    const doc = valid();
    doc.sections[0] = { ...doc.sections[0], key: "invented" };
    expect(validateProductPlanDocument(doc).ok).toBe(false);

    const dup = valid();
    dup.sections[1] = { ...dup.sections[0] };
    expect(validateProductPlanDocument(dup).ok).toBe(false);
  });

  it("rejects a status that disagrees with missingFields", () => {
    const doc = valid();
    const index = doc.sections.findIndex(
      (s: { missingFields: string[] }) => s.missingFields.length > 0,
    );
    doc.sections[index].status = "draft";
    expect(validateProductPlanDocument(doc).ok).toBe(false);
  });

  it("rejects approvalRequiredFor other than export", () => {
    const doc = { ...valid(), approvalRequiredFor: "validation" };
    expect(validateProductPlanDocument(doc).ok).toBe(false);
  });

  it("rejects a non-object body", () => {
    expect(validateProductPlanDocument("plan").ok).toBe(false);
    expect(validateProductPlanDocument(null).ok).toBe(false);
  });
});

describe("validateGameConcept", () => {
  it("requires a non-empty name", () => {
    expect(validateGameConcept({ name: "   " }).ok).toBe(false);
    expect(validateGameConcept({}).ok).toBe(false);
  });

  it("rejects unknown fields and wrong types", () => {
    expect(validateGameConcept({ name: "X", role: "admin" }).ok).toBe(false);
    expect(validateGameConcept({ name: "X", mechanics: "sběr" }).ok).toBe(
      false,
    );
  });

  it("accepts a minimal concept", () => {
    expect(validateGameConcept({ name: "Crystal Collector" }).ok).toBe(true);
  });
});
