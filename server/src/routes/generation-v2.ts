/**
 * generation-v2.routes.ts
 *
 * API layer for the Roblox Generation Core v1.0.
 * End-to-end: goal → blueprint → lua → assets → validation → export
 */

import { Router } from "express";
import { GameBlueprintEngine } from "../generation/blueprint/GameBlueprintEngine";
import { LuaGenerator } from "../generation/lua/LuaGenerator";
import { AssetGenerator } from "../generation/assets/AssetGenerator";
import { GameValidationEngine } from "../generation/validation/GameValidationEngine";
import { RobloxExportBuilder } from "../generation/export/RobloxExportBuilder";
import { PlannerEngine } from "../planning/core/PlannerEngine";
import { PlanExecutor } from "../planning/execution/PlanExecutor";
import { AgentRegistry } from "../agents/core/AgentRegistry";
import type { ProjectAccessControl } from "./projects";
import { requireApiKeyCapability } from "../common/middleware/security";
import { requireProjectAccessForBlueprint } from "./resourceAuthorization";
import { runDeterministicService } from "../planning/execution/deterministicServices";

export function createGenerationV2Router(
  agentRegistry: AgentRegistry,
  access: ProjectAccessControl,
): Router {
  const router = Router();
  const blueprintEngine = new GameBlueprintEngine();
  const luaGen = new LuaGenerator();
  const assetGen = new AssetGenerator();
  const validator = new GameValidationEngine();
  const exporter = new RobloxExportBuilder();
  const planner = new PlannerEngine();
  const executor = new PlanExecutor();

  // POST /generate/game — full end-to-end generation
  router.post("/game", async (req, res) => {
    try {
      const { intent, constraints, projectId } = req.body;
      if (typeof projectId !== "string" || projectId.trim().length === 0) {
        res
          .status(400)
          .json({ success: false, error: "projectId is required" });
        return;
      }
      if (!(await access.requireProjectAccess(req, res, projectId))) return;

      // 1. Plan
      const plan = planner.createPlan({
        intent: intent ?? "Generate a Roblox game",
        constraints: constraints ?? [],
        projectId,
      });
      const execResult = await executor.executePlan(
        plan.planId,
        plan.graph,
        (agent, input) => agentRegistry.executeAgent(agent, input),
        {
          projectId,
          stopOnFailure: false,
          serviceExecutor: runDeterministicService,
        },
      );

      // 2. Blueprint
      const blueprint = blueprintEngine.generate(execResult.outputs);

      // 3. Lua
      const lua = luaGen.generate(blueprint);

      // 4. Assets
      const assets = assetGen.generate(blueprint);

      // 5. Validate
      const validation = validator.validate(blueprint, lua, assets);

      // 6. Export — only when validation passed. A package built from
      // content the validator rejected is not a deliverable; publishing it
      // anyway is exactly the "structurally valid but not Roblox-valid"
      // failure this pipeline exists to close.
      if (!validation.passed) {
        res.status(422).json({
          success: false,
          error: "Generated game failed validation and was not exported",
          data: {
            blueprint: {
              id: blueprint.id,
              title: blueprint.title,
              genre: blueprint.genre,
              mechanics: blueprint.mechanics,
            },
            lua: { scripts: lua.totalScripts, lines: lua.totalLines },
            assets: { objects: assets.totalObjects },
            validation: {
              passed: validation.passed,
              score: validation.score,
              issues: validation.issues,
              errors: validation.errors,
              warnings: validation.warnings,
            },
            plan: {
              tasks: execResult.graph.getStats(),
              duration: execResult.totalDurationMs,
            },
          },
        });
        return;
      }

      const exportResult = exporter.build(blueprint, lua, assets);

      res.json({
        success: true,
        data: {
          blueprint: {
            id: blueprint.id,
            title: blueprint.title,
            genre: blueprint.genre,
            mechanics: blueprint.mechanics,
          },
          lua: { scripts: lua.totalScripts, lines: lua.totalLines },
          assets: { objects: assets.totalObjects },
          validation: {
            passed: validation.passed,
            score: validation.score,
            errors: validation.errors,
            warnings: validation.warnings,
          },
          export: {
            files: exportResult.totalFiles,
            projectName: exportResult.projectName,
          },
          plan: {
            tasks: execResult.graph.getStats(),
            duration: execResult.totalDurationMs,
          },
        },
      });
    } catch (error) {
      res.status(500).json({ success: false, error: "Game generation failed" });
    }
  });

  // POST /generate/blueprint — generate only the blueprint
  router.post("/blueprint", (req, res) => {
    if (
      !requireApiKeyCapability(
        req,
        res,
        "system.generation.v2.blueprint.generate",
        "request-generation-outputs",
      )
    ) {
      return;
    }
    try {
      const outputs = req.body.outputs ?? req.body;
      const blueprint = blueprintEngine.generate(outputs);
      res.json({ success: true, data: blueprint });
    } catch (error) {
      res
        .status(500)
        .json({ success: false, error: "Blueprint generation failed" });
    }
  });

  // POST /generate/lua — generate Lua from a blueprint
  router.post("/lua", async (req, res) => {
    try {
      const blueprint = req.body.blueprint;
      if (
        !(await requireProjectAccessForBlueprint(access, req, res, blueprint))
      ) {
        return;
      }
      const lua = luaGen.generate(blueprint);
      res.json({ success: true, data: lua });
    } catch (error) {
      res.status(500).json({ success: false, error: "Lua generation failed" });
    }
  });

  // POST /generate/export — generate export package
  router.post("/export", async (req, res) => {
    try {
      const { blueprint, lua, assets } = req.body;
      if (!blueprint?.id || !lua || !assets) {
        res.status(400).json({
          success: false,
          error: "blueprint with id, lua, and assets required",
        });
        return;
      }
      if (
        !(await requireProjectAccessForBlueprint(access, req, res, blueprint))
      ) {
        return;
      }

      // Fail closed: this endpoint receives blueprint/lua/assets straight
      // from the caller, so they may never have passed the validator at all.
      // Reuse the same GameValidationEngine the /game path uses rather than
      // trusting caller-supplied content directly.
      const validation = validator.validate(blueprint, lua, assets);
      if (!validation.passed) {
        res.status(422).json({
          success: false,
          error: "Generated game failed validation and was not exported",
          data: {
            validation: {
              passed: validation.passed,
              score: validation.score,
              issues: validation.issues,
              errors: validation.errors,
              warnings: validation.warnings,
            },
          },
        });
        return;
      }

      const result = exporter.build(blueprint, lua, assets);
      res.json({ success: true, data: result });
    } catch (error) {
      res.status(500).json({ success: false, error: "Export failed" });
    }
  });

  return router;
}
