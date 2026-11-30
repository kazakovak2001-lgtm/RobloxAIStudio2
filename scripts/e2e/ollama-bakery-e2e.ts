/**
 * ollama-bakery-e2e.ts
 *
 * Purpose: backend half of the first real end-to-end test. Runs the existing
 * PlannerEngine -> PlanExecutor -> AgentRegistry -> LLM provider chain for the
 * "Pekarna" concept, records the output through the existing
 * GenerationArtifactRecorder/ArtifactStore (incl. VALIDATION), and prints what
 * actually happened. Mirrors GameGenerationService.enqueueGeneration; it adds
 * no pipeline logic of its own.
 *
 * Run from the RobloxAIStudio2 repo root (local machine with Ollama):
 *   DEFAULT_PROVIDER=ollama OLLAMA_URL=http://127.0.0.1:11434 \
 *   OLLAMA_MODEL=qwen3.5-codex-16k:latest OLLAMA_TIMEOUT_MS=900000 \
 *   REQUIRE_LLM_PROVIDER=true OUT_DIR=./artifacts/ollama-e2e \
 *   npx tsx /path/to/ollama-bakery-e2e.ts
 *
 * Sends the concept text only to the OLLAMA_URL endpoint. Exit code: 0 = ready
 * AI result, 1 = ran but not a clean AI result (fallback/validation/failed
 * agents), 2 = provider is not Ollama / not configured.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const REPO = process.cwd();
// file:// URL: Windows absolute paths are rejected by the ESM loader.
const src = (p: string) =>
  pathToFileURL(path.join(REPO, "server/src", p)).href;

async function main() {
  const { LLMProviderFactory } = await import(src("providers/providerFactory"));
  const { AgentRegistry } = await import(src("agents/core/AgentRegistry"));
  const { PlannerEngine } = await import(src("planning/core/PlannerEngine"));
  const { PlanExecutor } = await import(src("planning/execution/PlanExecutor"));
  const { ArtifactStore } = await import(src("pipeline/v2"));
  const { GenerationArtifactRecorder } = await import(
    src("studio/artifacts/GenerationArtifactRecorder")
  );
  const { generateGameDesignSeed } = await import(
    src("execution/gameDiversityEngine")
  );

  const resolved = LLMProviderFactory.create();
  if (process.env.DEFAULT_PROVIDER !== "ollama" || resolved.mode !== "ollama" || !resolved.provider) {
    console.error(`REFUSED: provider resolved to '${resolved.mode}', expected ollama (DEFAULT_PROVIDER=ollama).`);
    process.exit(2);
  }
  console.log(`provider=${resolved.mode} model=${resolved.model} info=${resolved.info}`);

  // Counting wrapper: records the provider/model of every real LLM request.
  const calls: Array<{ n: number; provider: string; ms: number; ok: boolean }> = [];
  const inner = resolved.provider;
  const counted = Object.create(inner);
  for (const method of ["generate", "generateWithMeta"] as const) {
    if (typeof inner[method] !== "function") continue;
    counted[method] = async (...args: unknown[]) => {
      const t = Date.now();
      const entry = { n: calls.length + 1, provider: inner.name, ms: 0, ok: false };
      calls.push(entry);
      try {
        const out = await (inner[method] as (...a: unknown[]) => Promise<unknown>).apply(inner, args);
        entry.ok = true;
        // Raw model output, kept locally so a rejected attempt can be read.
        // Contains only the game concept and generated text, never keys.
        try {
          const text = typeof out === "string" ? out : String((out as { content?: unknown })?.content ?? "");
          const dir = path.join(process.env.OUT_DIR ?? "./artifacts/ollama-e2e", "llm-raw");
          mkdirSync(dir, { recursive: true });
          writeFileSync(path.join(dir, `${String(entry.n).padStart(2, "0")}.txt`), text);
        } catch {
          /* diagnostics only; never affects the run */
        }
        return out;
      } finally {
        entry.ms = Date.now() - t;
      }
    };
  }

  const projectId = "e2e-project-bakery";
  const executionId = `e2e-exec-${Date.now()}`;
  const blueprint = {
    id: "e2e-blueprint",
    project_id: projectId,
    name: "Pekárna",
    description:
      "Hráč provozuje pekárnu. Peče chléb v peci. Zákazníci jsou NPC. Hráč musí prodat pět bochníků chleba. Za získanou měnu může vylepšit pec. Jasná ekonomika a progrese.",
    genre: ["tycoon"],
    status: "draft",
    version: 1,
    gameplay: {
      mechanics: [
        { name: "baking bread in an oven", description: "Player bakes loaves", parameters: {} },
        { name: "selling to NPC customers", description: "Customers buy bread for currency", parameters: {} },
        { name: "oven upgrade", description: "Spend currency to upgrade the oven", parameters: {} },
      ],
    },
  } as never;
  const seed = generateGameDesignSeed({ blueprint, executionId, userId: "e2e-user" });
  const enriched = { ...(blueprint as object), generation_metadata: { gameDesignSeed: seed } };

  const registry = new AgentRegistry(counted);
  const plan = new PlannerEngine().createPlan({
    intent: "Generate game: Pekárna",
    constraints: [],
    projectId,
    context: { blueprint: enriched, gameDesignSeed: seed },
  });
  const executor = new PlanExecutor();
  const started = Date.now();
  const result = await executor.executePlan(
    executionId,
    plan.graph,
    (agent: string, input: object) =>
      registry.executeAgent(agent, { ...input, blueprint: enriched, gameDesignSeed: seed }),
    { projectId, stopOnFailure: false },
  );

  const nodes = result.graph.getAllNodes();
  const perAgent = nodes.map((n: any) => ({
    agent: n.agent,
    status: n.status,
    fallback: n.output?._usedFallback === true,
    error: n.error ?? null,
  }));
  const anyFallback = perAgent.some((a: any) => a.fallback);
  const anyFailed = perAgent.some((a: any) => a.status !== "done");

  const store = new ArtifactStore();
  let recordError: string | null = null;
  try {
    await new GenerationArtifactRecorder(store).record(executionId, nodes, projectId, {});
  } catch (e) {
    recordError = e instanceof Error ? e.message : String(e);
  }
  const artifacts = store.getByPipeline(executionId).filter((a: any) => a.projectId === projectId);
  const byStage = (s: string) => artifacts.find((a: any) => a.stage === s);
  const validation = byStage("VALIDATION")?.content as any;
  const design = byStage("GAME_DESIGN")?.content as any;
  const lua = byStage("LUA_GENERATION")?.content as any;

  const out = process.env.OUT_DIR ?? "./artifacts/ollama-e2e";
  mkdirSync(out, { recursive: true });
  const summary = {
    executionId,
    provider: resolved.mode,
    model: resolved.model,
    llmRequests: calls,
    allRequestsOllama: calls.length > 0 && calls.every((c) => c.provider === inner.name),
    durationMs: Date.now() - started,
    agents: perAgent,
    ai_mode: anyFallback || calls.length === 0 ? "fallback" : "ai",
    // Why Lua is (not) AI-authored: the generator stamps its own tier and,
    // for the deterministic safe repair, the reason every AI attempt failed.
    luaGeneration: (() => {
      const node: any = nodes.find((n: any) => n.agent === "lua_generator");
      const gen = node?.output?.lua_generator;
      return {
        generationMode: gen?.generationMode ?? null,
        repairReason: gen?.repairReason ?? null,
        usedFallback: node?.output?._usedFallback === true,
      };
    })(),
    recordError,
    artifacts: artifacts.map((a: any) => ({ stage: a.stage, id: a.id, version: a.version, hash: a.hash })),
    validation: validation && { passed: validation.passed, blocking: validation.blockingFailures, advisory: validation.advisoryFailures, checks: validation.checks },
    designKeys: design ? Object.keys(design) : null,
    hasOverview: !!design?.overview,
    npcCount: Array.isArray(design?.npcs) ? design.npcs.length : 0,
    questCount: Array.isArray(design?.quests) ? design.quests.length : 0,
    luaFiles: (lua?.scripts ?? []).map((s: any) => s.path),
  };
  writeFileSync(path.join(out, "summary.json"), JSON.stringify(summary, null, 2));
  if (design) writeFileSync(path.join(out, "game-design.json"), JSON.stringify(design, null, 2));
  for (const s of lua?.scripts ?? []) {
    const file = path.join(out, "lua", s.path);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, s.content);
  }
  console.log(JSON.stringify(summary, null, 2));

  const clean = !anyFallback && !anyFailed && !recordError && validation?.passed === true && calls.length > 0;
  console.log(clean ? "RESULT: ready (real AI, validated)" : "RESULT: NOT a clean AI result");
  process.exit(clean ? 0 : 1);
}

main().catch((e) => {
  console.error("E2E script error:", e);
  process.exit(1);
});
