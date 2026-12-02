# AgentsRoom handover: Backend

Status: product commit `27c66fd` and an administrative pin commit on top of it, both local. Nothing is pushed, merged or opened as a PR. Push and PR need explicit owner approval for each repository.

This is the handover for the Backend repository only. The Frontend has its own handover in its repository root (`AGENTSROOM_HANDOVER.md`).

## 1. Release pair

- Backend: `27c66fdb2f128db86090d8c677e62132a203cc8d` (local commit on `release/cutover-1e-candidate`, on top of `ca974b5`).
- Frontend: `0edb384eeb225f578f679a4759427a85c801124c` (local commit on `main`, on top of `85f5370`).
- Recorded in `config/cutover/release-baseline.inventory.json` and in the Frontend `config/integration/paired-release.json` (RELEASE-BASELINE-2, see `DECISION_LOG.md`).
- Previous pairs are historical and no longer used: RELEASE-BASELINE-1 (`ca974b5` / `85f5370`) and PAIR-CONTROL-2 (`db2b47d2` / `4ed1b237`). They are kept in `runtimePair.previousRuntimePairs`.
- Both product commits are local only and nothing is pushed. The pin is the product commit `27c66fd`. The administrative commit that records the pin sits on top. `verify-paired-repositories.mjs` (Frontend repository) checks that the pinned commit exists and is an ancestor of HEAD. It does not require HEAD to equal the pin. The Backend inventory must pin the same pair.

## 2. Architecture rules (binding)

- **PlanExecutor** (`server/src/planning/execution/PlanExecutor.ts`) is the only generation engine. The concept pipeline runs on it through `server/src/pipeline/v2/conceptRunner.ts`.
- **PipelineEngine** (`server/src/pipeline/v2/PipelineEngine.ts`) is the single owner of runs, artifacts and audit for the concept route. Do not add a second registry, artifact store or audit source.
- **AutonomousOrchestrator** is the session lifecycle layer only.
- The legacy `PipelineExecutor`, `PipelineContext`, `ai/context` and `ai/memory` were removed.
- Cancel: `cancelling` is in progress, `cancelled` is final. Cancel returns once the request is accepted.
- Each run has one `RunLifecycle` in an in-process `RunRegistry`. The registry is not shared between processes and does not survive a restart.

## 3. AI rules (binding)

- **Ollama-only.** Ollama is the only LLM provider. It is configured with `OLLAMA_URL` or `OLLAMA_LOCAL=true`.
- With no provider configured, generation is refused with a clear error. There is no deterministic or cloud fallback.
- Cloud API keys must not influence provider selection.
- `GET /health` reports `llm` and `llmStatus`:
  - `llmStatus: "connected"`: a provider was constructed from configuration. Nothing is probed, so this is not a reachability check and no LLM is called.
  - `llmStatus: "not_configured"`: nothing was requested or configured.
  - `llmStatus: "unavailable"`: a provider was requested but refused or could not be constructed.
  - `llm` carries the provider name when a provider resolved. Otherwise it carries the same value as `llmStatus`. The former value `"stub"` is removed.

## 4. The eight canonical roles

The owner approved eight canonical main roles on 2026-12-02. This table shows what the repository actually contains. Status vocabulary follows `CLAUDE.md`.

| Canonical role       | Status                | What exists in the repository                                                                                            |
| -------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Creative Director    | PLANNED               | No agent and no DAG node.                                                                                                |
| Game World Designer  | PARTIALLY IMPLEMENTED | Deterministic `WORLD_MODEL` service (`worldModelFrom`). Not an agent.                                                    |
| Economy Designer     | PLANNED               | No agent and no DAG node.                                                                                                |
| Narrative Designer   | PLANNED               | No agent and no DAG node.                                                                                                |
| Luau Architect       | PARTIALLY IMPLEMENTED | `lua_generator` agent on the `LUA_GENERATION` stage. Live generation is not verified.                                    |
| Performance Engineer | UNVERIFIED            | `performance` agent (`PerformanceAgent.ts`) on the `OPTIMIZATION` stage. Not run live.                                   |
| Security Engineer    | PARTIALLY IMPLEMENTED | Deterministic `SECURITY_REVIEW` service (`securityReviewFrom`). Not an agent.                                            |
| QA & Playtester      | PARTIALLY IMPLEMENTED | Deterministic `VALIDATION` service (`validationReportFrom`). No playtest. The `tester` agent is not on the concept path. |

Documentation is a separate system capability (the `documentation` agent on the `DOCUMENTATION` stage), not one of the eight.

Open owner decision: the approved rule says Creative Director, Economy Designer and Narrative Designer must become real DAG nodes. They are missing, and the eight roles do not map one to one onto the 13 concept stages. Not implemented in this closing step.

## 5. Backend-only lifecycle (documented, not a client)

The concept experience lifecycle is implemented and tested on the backend only. The Frontend does not have a client for it and calls only `POST /concept/generate`. The owner decided not to implement the Frontend client in this release.

Backend-only endpoints (under `/api/concept`), kept with their tests in `server/src/__tests__/conceptRoute.lifecycle.test.ts` and the concept route tests:

- start: `POST /experience/generate` (awaits the run), `POST /experience/generate-direct` (returns once accepted)
- status and history: `GET /experience/status/:pipelineId`, `GET /experience/history`
- pause and resume: `POST /experience/:pipelineId/pause`, `POST /experience/:pipelineId/resume`
- cancel: `POST /experience/:pipelineId/cancel`
- retry: `POST /experience/:pipelineId/retry`, `POST /experience/:pipelineId/stage/:stage/retry`
- artifacts: `GET /experience/:pipelineId/artifacts`, `GET /experience/artifact/:artifactId`, `POST /experience/artifact/:artifactId/approve`, `POST /experience/artifact/:artifactId/reject`, `POST /experience/artifact/:artifactId/comment`, `POST /experience/artifact/:artifactId/edit`
- review, metrics and audit: `GET /experience/:pipelineId/review`, `GET /experience/:pipelineId/metrics`, `GET /experience/:pipelineId/audit`

The only route the Frontend calls is `POST /generate` (concept).

Cancel changed contract: the response reports the real status (`cancelling` or `cancelled`), not always `cancelled`. Clients must read the status.

## 6. What is done

- Concept pipeline on PlanExecutor with pause, resume, cancel, retry and checkpoints. Cancel reaches a running LLM request through the run's `AbortController`.
- Concept route integration tests over real HTTP with a fake agent registry.
- Removal of the legacy executor and of the `ai/context` and `ai/memory` modules, including their tests.
- Health reports the LLM status described in section 3.

## 7. Verification

Results from the product commit (verified earlier, code unchanged since). Results marked as carried over are not re-run in the pin commit.

- Full backend test suite: 257 files and 2343 tests pass, 2 files and 4 tests skipped. Run after the removal of `ai/context` and `ai/memory`.
- Targeted after the `/health` change: `providerFactory.test.ts`, 34 of 34 pass.
- `npm run typecheck`, `npm run lint`, `npm run validate` and `npm run validate:documentation-authority` pass.
- `build:server` and `build:bundle` pass.
- Local smoke, no LLM configured (`env -u OLLAMA_URL -u OLLAMA_BASE_URL -u OLLAMA_LOCAL`): `GET /health` returns 200, `GET /api/concept/experience/status/none` returns 404, and `POST /api/concept/generate` without a session returns 401.
- **E2E NOT RUN**: the Frontend suite `scripts/e2e-backend.mjs` (41 checks) starts AI generation. It needs a live Ollama, so it has not been run and must not be reported as PASS.
- **E2E NOT RUN**: any live generation, Ollama call or Roblox export.
- **NOT RUN**: `scripts/cutover/verify-release-baseline-readiness.mjs` fails on the inventory schema (version 2, script expects 1) and on the CUTOVER-1D branch topology. It fails before this release change and was not fixed here.

## 8. Open items

- `planning-run-registry` (`config/runtime/runtime-ownership.json`) is `bounded-adapter` and `adapter-only`. Owner review of the classification is pending. Multi-process operation is not supported: cancel reaches a run only in the process that owns it.
- Live Ollama generation is not tested.
- The eight roles: three are PLANNED (see section 4).
- Release branch names in `paired-release.json` (`candidateBranch`) are informational and no longer match the pinned commits. Owner must choose the branch names to record.
- Inventories (`_inventory_raw.txt`, `ProjectStructure.txt`) are generated from `git ls-files`. They still list deleted files until those deletions are staged or committed.

## 9. Safe order for closing

1. Owner reviews the administrative pin commit on top of `27c66fd`.
2. Stage only the reviewed paths. Do not stage unrelated files.
3. Run `node scripts/cleanup/generate-tracked-inventories.mjs` and check that `git ls-files` matches the inventories.
4. Run `verify-paired-repositories.mjs` from the Frontend checkout. Both checkouts must be clean. It checks the pins as ancestors, not as HEAD equality.
5. Commit each repository separately, with explicit approval. Push and PR need their own approval.

## 10. Rules for agents taking over

- No commit, push, merge or PR without explicit owner approval. An approval for a local commit does not cover a push.
- Do not change `cloud/`.
- Do not call a live LLM. Do not run a Roblox export.
- Keep the Ollama-only rule. Do not add a cloud provider or a fallback.
- Do not treat a planned or unfinished role as implemented. Use the statuses above.
- Do not implement the Frontend client for the concept experience lifecycle without a new owner decision.
- Historical documents stay unchanged. Corrections go in a new record.
