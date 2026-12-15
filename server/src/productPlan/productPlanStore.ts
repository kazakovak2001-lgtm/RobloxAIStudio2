/**
 * Durable, project-scoped storage for ProductPlan.
 *
 * One plan per project. The record key is composite (`${projectId}:product-plan`),
 * so a bare id can never address another tenant's record. Every read verifies
 * that the stored record belongs to the requested project and fails closed
 * (returns null) on any mismatch.
 *
 * Writes go through applyDurableBatch with provider-enforced preconditions:
 *  - create uses requireAbsent, so two concurrent creates cannot both win;
 *  - update uses requireMatch on the exact prior record, so a stale writer
 *    gets a conflict instead of silently overwriting a newer version.
 * A write is reported as successful only after the provider acknowledges it.
 */

import type { ProductPlanDraft } from "./productPlan";

export const PRODUCT_PLAN_COLLECTION = "productPlans";

/**
 * The durable set mutation this store issues. Declared here so the domain does
 * not import the platform layer; the StorageProvider accepts this shape.
 */
export interface ProductPlanMutation {
  readonly operation: "set";
  readonly collection: string;
  readonly id: string;
  readonly data: unknown;
  readonly requireAbsent?: boolean;
  readonly requireMatch?: boolean;
  readonly expectedData?: unknown;
}

/** Storage operations this store needs. StorageProvider satisfies them. */
export interface ProductPlanStorage {
  get<T>(collection: string, id: string): T | null;
  applyDurableBatch(
    mutations: readonly ProductPlanMutation[],
  ): Promise<readonly unknown[]>;
}

/** Matches the platform's DurableStorageConflictError by name (no platform import). */
function isStorageConflict(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "DurableStorageConflictError"
  );
}

export interface ProductPlanRecord {
  readonly projectId: string;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly plan: ProductPlanDraft;
}

export class ProductPlanConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProductPlanConflictError";
  }
}

export class ProductPlanVersionError extends Error {
  constructor(
    readonly currentVersion: number,
    readonly expectedVersion: number,
  ) {
    super(
      `Product plan version is ${currentVersion}, expected ${expectedVersion}`,
    );
    this.name = "ProductPlanVersionError";
  }
}

export function productPlanKey(projectId: string): string {
  return `${projectId}:product-plan`;
}

export interface ProductPlanStore {
  /** Returns null when the project has no plan or the record is foreign. */
  get(projectId: string): ProductPlanRecord | null;
  /** Fails with ProductPlanConflictError when a plan already exists. */
  create(
    projectId: string,
    plan: ProductPlanDraft,
    now: Date,
  ): Promise<ProductPlanRecord>;
  /**
   * Replaces the plan only when the stored version equals expectedVersion.
   * Fails with ProductPlanVersionError on a stale version.
   */
  update(
    projectId: string,
    expectedVersion: number,
    plan: ProductPlanDraft,
    now: Date,
  ): Promise<ProductPlanRecord | null>;
  /**
   * Project-deletion hook. Reads only: returns the delete mutation for the
   * project's own plan, or nothing when the project has no plan or the record
   * is foreign. The coordinator commits it in the same batch as the project.
   */
  prepareProjectDeletion(
    projectId: string,
  ): readonly { operation: "delete"; collection: string; id: string }[];
}

function isRecord(
  value: unknown,
  projectId: string,
): value is ProductPlanRecord {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Partial<ProductPlanRecord>;
  return record.projectId === projectId && typeof record.version === "number";
}

export function createProductPlanStore(
  storage: ProductPlanStorage,
): ProductPlanStore {
  const readOwned = (projectId: string): ProductPlanRecord | null => {
    const raw = storage.get<ProductPlanRecord>(
      PRODUCT_PLAN_COLLECTION,
      productPlanKey(projectId),
    );
    // Fail closed: a record whose project does not match is treated as absent.
    return isRecord(raw, projectId) ? raw : null;
  };

  return {
    get(projectId) {
      return readOwned(projectId);
    },

    prepareProjectDeletion(projectId) {
      if (!readOwned(projectId)) return [];
      return [
        {
          operation: "delete" as const,
          collection: PRODUCT_PLAN_COLLECTION,
          id: productPlanKey(projectId),
        },
      ];
    },

    async create(projectId, plan, now) {
      const record: ProductPlanRecord = {
        projectId,
        version: 1,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
        plan,
      };
      try {
        await storage.applyDurableBatch([
          {
            operation: "set",
            collection: PRODUCT_PLAN_COLLECTION,
            id: productPlanKey(projectId),
            data: record,
            requireAbsent: true,
          },
        ]);
      } catch (error) {
        if (isStorageConflict(error)) {
          throw new ProductPlanConflictError("Product plan already exists");
        }
        throw error;
      }
      return record;
    },

    async update(projectId, expectedVersion, plan, now) {
      const current = readOwned(projectId);
      if (!current) return null;
      if (current.version !== expectedVersion) {
        throw new ProductPlanVersionError(current.version, expectedVersion);
      }
      const next: ProductPlanRecord = {
        projectId,
        version: current.version + 1,
        createdAt: current.createdAt,
        updatedAt: now.toISOString(),
        plan,
      };
      try {
        await storage.applyDurableBatch([
          {
            operation: "set",
            collection: PRODUCT_PLAN_COLLECTION,
            id: productPlanKey(projectId),
            data: next,
            requireMatch: true,
            expectedData: current,
          },
        ]);
      } catch (error) {
        if (isStorageConflict(error)) {
          // Another writer changed the record between read and write.
          const latest = readOwned(projectId);
          throw new ProductPlanVersionError(
            latest?.version ?? -1,
            expectedVersion,
          );
        }
        throw error;
      }
      return next;
    },
  };
}
