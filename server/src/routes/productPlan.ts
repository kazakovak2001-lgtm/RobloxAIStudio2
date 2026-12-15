/**
 * ProductPlan API, mounted under /api/projects/:projectId/product-plan.
 *
 * Every route checks project access before it touches the store. Requests
 * for a project the caller does not own receive the same 404 as a missing
 * project, so the route does not reveal whether the project exists.
 */

import type { Request, Response } from "express";
import { Router } from "express";
import { buildProductPlanDraft } from "../productPlan/productPlan";
import {
  ProductPlanConflictError,
  ProductPlanVersionError,
  type ProductPlanStore,
} from "../productPlan/productPlanStore";
import {
  validateGameConcept,
  validateProductPlanDocument,
} from "../productPlan/productPlanValidation";

export interface ProductPlanRouterOptions {
  access: {
    requireProjectAccess(
      req: Request,
      res: Response,
      projectId: string,
    ): Promise<boolean>;
  };
  store: ProductPlanStore;
  now?: () => Date;
}

export function createProductPlanRouter(
  options: ProductPlanRouterOptions,
): Router {
  const { access, store } = options;
  const now = options.now ?? (() => new Date());
  const router = Router({ mergeParams: true });
  const path = "/:projectId/product-plan";

  router.post(path, async (req, res) => {
    const projectId = String(req.params.projectId);
    if (!(await access.requireProjectAccess(req, res, projectId))) return;

    const concept = validateGameConcept(req.body?.concept);
    if (!concept.ok) {
      res.status(400).json({
        success: false,
        error: "Invalid concept",
        details: concept.errors,
      });
      return;
    }

    const plan = buildProductPlanDraft(concept.value);
    // The deterministic skeleton is validated too, so the stored document
    // always passes the same checks as an update.
    const check = validateProductPlanDocument(plan);
    if (!check.ok) {
      res.status(500).json({
        success: false,
        error: "Plan skeleton invalid",
        details: check.errors,
      });
      return;
    }

    try {
      const record = await store.create(projectId, plan, now());
      res.status(201).json({ success: true, data: record });
    } catch (error) {
      if (error instanceof ProductPlanConflictError) {
        res
          .status(409)
          .json({ success: false, error: "Product plan already exists" });
        return;
      }
      res
        .status(500)
        .json({ success: false, error: "Product plan could not be saved" });
    }
  });

  router.get(path, async (req, res) => {
    const projectId = String(req.params.projectId);
    if (!(await access.requireProjectAccess(req, res, projectId))) return;

    // A project without a plan is a normal state, not a missing resource:
    // answer 200 with data null so clients do not log a failed request.
    // Access is still checked above, so a foreign project remains a 404.
    const record = store.get(projectId);
    res.json({ success: true, data: record ?? null });
  });

  // Rebuilds the plan from the saved brief as a new version. The client sends
  // the concept it read and the version it last saw; a stale version is 409.
  router.post(`${path}/refresh`, async (req, res) => {
    const projectId = String(req.params.projectId);
    if (!(await access.requireProjectAccess(req, res, projectId))) return;

    const concept = validateGameConcept(req.body?.concept);
    if (!concept.ok) {
      res.status(400).json({
        success: false,
        error: "Invalid concept",
        details: concept.errors,
      });
      return;
    }
    const expectedVersion = req.body?.expectedVersion;
    if (!Number.isInteger(expectedVersion) || (expectedVersion as number) < 1) {
      res.status(400).json({
        success: false,
        error: "expectedVersion must be a positive integer",
      });
      return;
    }

    const plan = buildProductPlanDraft(concept.value);
    const check = validateProductPlanDocument(plan);
    if (!check.ok) {
      res.status(500).json({
        success: false,
        error: "Plan skeleton invalid",
        details: check.errors,
      });
      return;
    }

    try {
      const record = await store.update(
        projectId,
        expectedVersion as number,
        plan,
        now(),
      );
      if (!record) {
        res
          .status(404)
          .json({ success: false, error: "Product plan not found" });
        return;
      }
      res.json({ success: true, data: record });
    } catch (error) {
      if (error instanceof ProductPlanVersionError) {
        res.status(409).json({
          success: false,
          error: "Product plan version conflict",
          currentVersion: error.currentVersion,
          expectedVersion: error.expectedVersion,
        });
        return;
      }
      res
        .status(500)
        .json({ success: false, error: "Product plan could not be saved" });
    }
  });

  router.put(path, async (req, res) => {
    const projectId = String(req.params.projectId);
    if (!(await access.requireProjectAccess(req, res, projectId))) return;

    const expectedVersion = req.body?.expectedVersion;
    if (!Number.isInteger(expectedVersion) || (expectedVersion as number) < 1) {
      res.status(400).json({
        success: false,
        error: "expectedVersion must be a positive integer",
      });
      return;
    }

    const check = validateProductPlanDocument(req.body?.plan);
    if (!check.ok) {
      res
        .status(400)
        .json({ success: false, error: "Invalid plan", details: check.errors });
      return;
    }

    try {
      const record = await store.update(
        projectId,
        expectedVersion as number,
        check.value,
        now(),
      );
      if (!record) {
        res
          .status(404)
          .json({ success: false, error: "Product plan not found" });
        return;
      }
      res.json({ success: true, data: record });
    } catch (error) {
      if (error instanceof ProductPlanVersionError) {
        res.status(409).json({
          success: false,
          error: "Product plan version conflict",
          currentVersion: error.currentVersion,
          expectedVersion: error.expectedVersion,
        });
        return;
      }
      res
        .status(500)
        .json({ success: false, error: "Product plan could not be saved" });
    }
  });

  return router;
}
