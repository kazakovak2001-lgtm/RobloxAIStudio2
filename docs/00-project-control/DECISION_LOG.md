# Decision Log

All significant architectural and product decisions are recorded here.

---

## 2026-12-02 — RELEASE-BASELINE-1: Pin the Release Pair to Backend `ca974b5` and Frontend `85f5370`

**Decision**: The release pair for the AgentsRoom handover is backend `ca974b53931e71535036924cd2ac1b68a55c31c6` and Frontend `85f5370489aeac4b3c28e9547b5186de9139a64b`. The previous pair (backend `db2b47d2`, Frontend `4ed1b237`) is replaced in `config/cutover/release-baseline.inventory.json` and in the Frontend `config/integration/paired-release.json`.  
**Reason**: Owner decision on 2026-12-02. The working trees are the current state of both repositories.  
**Affected systems**: Release baseline inventory (backend), paired-release manifest (Frontend), `FRONTEND_BACKEND_INTEGRATION_STATUS.md` (Frontend).  
**Status**: The pin is recorded in the working trees, not committed. `verify-paired-repositories.mjs` requires clean checkouts, so it cannot pass until both repositories are committed. The release-baseline readiness script (`scripts/cutover/verify-release-baseline-readiness.mjs`) fails on schema version 2 and on the CUTOVER-1D branch topology. That failure predates this entry and is not fixed here.

---

## 2026-12-02 — HEALTH-LLM-1: `/health` Reports an LLM Status, Not `stub`

**Decision**: `describeAiMode` adds `llmStatus` with the values `connected` (a provider was constructed from configuration; nothing is probed, so no LLM is called), `not_configured` (nothing was requested or configured) and `unavailable` (a provider was requested but refused or could not be constructed). The `llm` field keeps the provider name when a provider resolved. Otherwise it carries the same value as `llmStatus`. The former value `"stub"` is removed.  
**Reason**: Owner decision on 2026-12-02. `stub` named a stub that does not run.  
**Compatibility**: `llm` keeps its shape. Its value changes from `"stub"` to `not_configured` or `unavailable`. The Frontend does not read the `llm` field.  
**Affected systems**: `server/src/providers/providerFactory.ts`, `GET /health` in `server/src/index.ts`, providerFactory unit tests.  
**Status**: Implemented in the working tree, not committed. Verified by backend unit tests only.

---

## 2026-12-02 — PAIR-CONTROL-2: Repin the Runtime Pair to Release `db2b47d2`

**Decision**: Repin `config/cutover/release-baseline.inventory.json`.
`runtimePair.backend.commit` moves from `669cc1a3` to `db2b47d2` (release head, "persist gameplay
configuration"), `runtimePair.frontend.runtimeCommit` from `53eddd8b` to `4ed1b237` (Frontend
`main` with the game creation input windows), `runtimePair.id` follows both, and
`frontendRelease.commit` moves from `fcb119c8` to `8042c8d92bce6a7ac16d60771cfa3e4019fdcb44`, the Frontend merge
commit that carries the matching manifest. `scripts/ci/verify-frontend-control-pair.sh` now also
requires the Frontend manifest's `backend.candidateSha` to equal the backend runtime commit, as
`release-pair-freshness.yml` already does.

**Reason**: PAIR-CONTROL-1 step 1 ran on 2026-11-18 (Frontend 4ed1b23 pinned backend `1c897674`)
but steps 2 and 3 did not, so the backend authority still named `669cc1a3` and the Frontend
control branch still pointed at `fcb119c8`. The same Frontend change also replaced the exact-SHA
backend checkout with the moving `release/cutover-1e-candidate` tip, so the Frontend paired jobs
passed only while the tip equalled the pin and fail once the release branch advances.

**Procedure**: unchanged from PAIR-CONTROL-1 (Frontend PR, then move `pair/release-control`,
then this backend PR).

**Boundary**: Configuration, one CI verification script and documentation; no runtime change.

---

## 2026-10-21 — CLEANUP-2C: Remove the Unreachable Duplicate Asset Engine

**Decision**: Delete `server/src/assets/` (a second `AssetGenerationEngine`, `AssetRegistry`,
`AssetManifestBuilder`, `AssetReferenceResolver` and `AssetValidationService`, with its own test)
and its `architecture.manifest.json` domain.

**Reason**: The forensic audit (2026-10-20) recorded two `AssetGenerationEngine` implementations.
Resolving every relative import in `server/src` shows no file outside the directory imports
`server/src/assets/`. Every consumer, including the routes, `GameArtifactBuilder`,
`RobloxExportBuilder` and `GameValidationEngine`, resolves to `server/src/generation/assets/`,
which is the live implementation and stays.

**Boundary**: Code removal only, no behavior change. Nothing was merged between the two copies,
because nothing reached the removed one.

**Recovery**: The deleted files are recoverable from release commit
`a77494a368737a377d2e4ac83832ceab190845d5`.

**Status**: Implemented, not yet released.

---

## 2026-10-21 — AGENT-TIMEOUT-1: Bound Every Agent LLM Call by the Provider's Request Budget

**Decision**: `BaseAgent.setLLM` wraps the provider so every `generate` call has a deadline:
the provider's request budget plus `AGENT_CALL_DEADLINE_MARGIN_MS` (5000 ms). Each of the six
providers reports its budget through `requestBudgetMs(options)`, computed by
`requestBudgetFor(timeout, maxRetries)`: every `withRetry` attempt bounded by the request timeout,
plus the backoff between attempts. A missed deadline raises `AgentCallDeadlineError`, which ends the
step without the agent-level retry loop.

**Reason**: `fetchWithTimeout` only bounds waiting for response headers. It clears its timer as
soon as `fetch` resolves, so a stalled response body or Ollama stream had no deadline at all and
could hang one step, and with it the serialized generation queue, indefinitely.
`BaseAgent.timeout` (30 s) was assigned and never read. Enforcing that fixed value instead would
have cut legitimate slow generations, since Ollama's budget is 241 s by default and longer with
`OLLAMA_TIMEOUT_MS`.

**Boundary**: The deadline frees the step; it does not cancel the request, because agents have no
`AbortSignal`. A provider without `requestBudgetMs` (test mocks) is left unwrapped and behaves as
before. An invalid budget (not finite or not positive) fails the call rather than running without
a deadline. `BaseAgent.timeout` is still unused. No contract field, route, schema or Frontend
change.

**Not decided**: A per-agent or per-execution wall-clock ceiling, and a monetary cost budget,
remain unsupported. AGENT-CONTRACT-1 records them as gaps.

**Evidence**: `server/src/agents/core/__tests__/agentCallDeadline.test.ts` asserts the literal
budgets (OpenAI 93000 ms, Ollama 241000 ms, Groq 67000 ms), that a hung provider fails once after
6000 ms for a 1000 ms budget, that a call inside its budget succeeds, that an unbudgeted provider
is unwrapped, and that an invalid budget is refused.

**Status**: Implemented, not yet released.

---

## 2026-10-21 — CLEANUP-2B: Remove the Unwired Collaboration, Analytics and Plugin Scaffolds

**Decision**: Delete `server/src/collaboration/` (v1.7 collaboration layer),
`server/src/analytics/` (phase-8 quality scorer, dashboard, version manager and multiplayer
validator) and `server/src/plugins/` (v1.5 compiler plugin SDK), with
`__tests__/productionQuality.test.ts`, their `architecture.manifest.json` domains and their
`MODULE_STATUS.md` rows.

**Reason**: No production file, route, dynamic import or frontend reference reaches any of them.
`collaboration/` is a third parallel agent coordinator next to the live
`agents/collaboration/AgentCoordinator` and the canonical `PlannerEngine`. `analytics/` scores
quality with additive heuristics (a 50-point base plus points for a config file), the kind of
fabricated measurement `PLAYTEST-TRUTH-1` removed. `plugins/` isolates plugin code only with
`Object.freeze` and a timeout, which is not a security boundary for untrusted code.

**Boundary**: Code removal only, no behavior change. `server/src/agents/collaboration/`,
`server/src/core/analytics/`, `server/src/evaluation/analytics/`, `routes/analytics.ts` and the
Studio plugin (`studio-plugin/`) are live and untouched.

**Not decided**: This does not reject the product capabilities. Evidence-based diagnostic
analytics stays planned as `ANALYTICS-2`. A plugin SDK, if it returns, needs its own scope with a
real isolation model; the removed sandbox must not be reused as a security boundary.

**Recovery**: The deleted files are recoverable from release commit `78b722d1834bc079817258b96f23164b44b1612d`.

**Status**: Implemented

---

## 2026-10-21 — PAIR-CONTROL-1: Move the Frontend Control Branch Off the Merged MAR-004 Branch

**Decision**: Repin the runtime pair in `config/cutover/release-baseline.inventory.json`. The
Frontend control branch becomes `pair/release-control`, a dedicated branch that is only moved
deliberately, instead of `fix/mar-004-generate-idempotency-key`. `runtimePair.backend.commit`
moves from `469cd207` to `669cc1a3`, `frontendRelease.commit` from `86d392cc` to `fcb119c8`
(Frontend#78 merge commit), and `runtimePair.id` follows the backend commit.
`runtimePair.frontend.runtimeCommit` stays `53eddd8b`.

**Reason**: Frontend PR #50 was merged on 2026-10-21, so the MAR-004 branch stopped moving at
`86d392cc` while Frontend `main` kept advancing. `Frontend Production Contract` resolves the
control head from this branch, so it kept testing a Frontend that no longer matched `main`.
Frontend#56 had repinned the Frontend manifest to `fa868eac`, but the conflict resolution in
`86d392c` ("Merge main into fix/mar-004…") restored `469cd207` and #50 carried that to `main`;
`git log -- <file>` hides this because merge commits are simplified away. Frontend#78 corrected
the manifest to `669cc1a3`. Pointing the control at `main` itself was rejected: the exact
`frontendRelease.commit == control head` check would break on every Frontend merge, including
dependency updates.

**Procedure** (order matters because the Frontend manifest is checked reciprocally):

1. Frontend PR updates `config/integration/paired-release.json` to the new backend SHA.
2. After it merges, move `pair/release-control` to the merge commit.
3. Backend PR updates `runtimePair.backend.commit`, `runtimePair.id` and
   `frontendRelease.commit` (the new control head).

**Boundary**: Configuration only; no workflow, script or runtime change. Neither repository has
branch protection, so nothing blocks a manual move of `pair/release-control`; the repin
procedure above is the control. A check that refuses a backwards move of the Frontend manifest
pin is not part of this change.

**Status**: Implemented in this change; the CI result on the pull request is the evidence.

---

## 2026-10-21 — CLEANUP-2A: Remove the Unwired Second Agent System and Provider Stack

**Decision**: Delete `server/src/agents/orchestrator/` (BaseAgentV2, CapabilityRegistry and its
orchestrator), `server/src/providers/ai/` (secondary provider factory, registry, health and
fallback with stub adapters), `server/src/ai/router.ts` (AIRouter) and the preview composition
stack `server/src/integration/PlatformIntegrationManager.ts` with
`EndToEndValidator.ts`, together with their tests and runtime-ownership records.

**Reason**: None of them is reachable from the production server. `AGENT_ARCHITECTURE_DECISION.md`
(2026-07-17) rejected BaseAgentV2, which has no implementations; the `providers/ai` adapters
return canned responses instead of calling any API, and `providers/providerFactory.ts` is the
canonical provider path; AIRouter has had no importer since ADR-0003; the only consumer of all of
them was the preview `PlatformIntegrationManager`, which `index.ts` never starts. Keeping them
leaves parallel agent and provider systems that read as production infrastructure.

**Boundary**: Code removal only, no behavior change. `server/src/agents/collaboration/` is live
(`routes/agentCollaboration.ts`, `AutonomousPhaseRegistry`) and untouched.
`ProductionAuditService` stays, minus its two directory-existence checks for the deleted
paths; whether it is kept is a separate decision. `collaboration/`, `analytics/` and
`plugins/` are out of scope for this slice.

**Not decided**: Removing this code does not reject the ideas. Cross-provider fallback and
per-agent provider/model routing remain possible future capabilities; `AGENT-CONTRACT-1` lists
per-agent provider/model as unsupported until runtime can enforce it. Either needs its own scope
over the canonical provider path.

**Recovery**: The deleted files are recoverable from release commit
`669cc1a361241146f22ef3d7ad343aebe29c3034`.

**Status**: Implemented

---

## 2026-10-21 — SECURITY-2G-C: Move the Gitleaks History Boundary Past the Registered False Positives

**Decision**: Move the gitleaks history boundary from `8dd23f88` (merge of PR #151) to
`76f4e7a7be1684ac7984533d6c8d698ba6c99e7e` (merge of PR #153, SECURITY-2G-C) and remove both
time-boxed `scannerExceptions`. Approved by the security owner.

**Reason**: Both exceptions cover findings in immutable history, not current content. The field
that triggered `generic-api-key` (`secretHistoryBoundary`) was already renamed to
`historyBoundaryCommit` in `97f7ddb8`; renaming again cannot remove findings in `18ec4c50` and
`703ea442`. Renewing every 30 days only maintains a known false positive.

**Evidence** (machine-verified 2026-10-21 with the official gitleaks 8.30.1 Windows x64 release,
SHA-256 `d29144de…afc4e` matching the release checksums file and the GitHub asset digest; clean
detached checkout of `fa868eac`; CI's flags `--redact=100 --report-format json`; **no** ignore
file):

- `--log-opts=8dd23f88..fa868eac` (227 commits scanned): exactly 2 findings, fingerprints
  `18ec4c504b30459b42ad37b643a32803ce0629c5:package.json:generic-api-key:16` and
  `703ea442fd52c1f20734170877dd309e8f9f25d2:package.json:generic-api-key:34` — the two registered
  exceptions, values redacted.
- `--log-opts=76f4e7a7..fa868eac` (204 commits scanned): 0 findings, with no ignore file and with
  an empty one.
- `18ec4c50` and `703ea442` are ancestors of `76f4e7a7`; `76f4e7a7` is an ancestor of `fa868eac`.
  Commits leaving the history scan: `git rev-list --count 8dd23f88..76f4e7a7` = 29 (the
  SECURITY-2G-C delivery itself).

**Affected systems**: `package.json` `securityPolicy.historyBoundaryCommit`,
`securityPolicy.scannerExceptions` (now empty) and the `validate:security-scanners` fixture
(expected boundary, exception count 0); `.github/workflows/security-sast-credential-scan.yml`
`SECURITY_HISTORY_BOUNDARY` and the push-event `SECURITY_BASE_SHA` fallback. Supersedes the
2026-10-20 renewal approved in issue #244; that renewal is no longer needed.

**Boundary**: Scan coverage only: the 29 commits above leave the history scan; current content
and every later commit stay scanned. No allowlist, no permanent exception, no change to the
30-day exception policy.

**Status**: Implemented, pending CI and merge.

---

## 2026-10-20 — HARDEN-3A Merged; CI Green on the Merged Head

**Decision**: Record that HARDEN-3A is merged and that its CI has run. The 2026-10-20
HARDEN-3A entry below stays unchanged; this entry supersedes its **Evidence** and **Status**
lines.

**Reason**: That entry was written before CI ran and states the CI jobs had not been run on
GitHub Actions and the status "Implemented, not yet released". Both are no longer accurate.

**Evidence**:

- PR #295 merged into `release/cutover-1e-candidate` as `fa868eac` (merge commit) from head
  `4a3961f0`. All 21 check runs on `4a3961f0` succeeded, including `Merge Gate`,
  `Composed HTTPS Release`, `Backend Release Image` and `Frontend Production Contract`
  (INT-201).
- Post-merge `push` CI on the merge commit `fa868eac` itself also completed green: CI Pipeline
  run 39498804702, Security SAST and Credential Scan 39498804713, Security Image and SBOM Scan
  39498804684, SECURITY-2G Consolidated Gate 39498804737. 19 check runs succeeded, including
  `Merge Gate`, `Composed HTTPS Release` and `Frontend Production Contract`; only
  `Commit Message Lint` was skipped, as it is on every `push` event.
- Follow-up fixes inside #295 after review: compose forwards every credential
  `LLMProviderFactory` reads (`68dedc03`) and `OLLAMA_URL` falls back to `OLLAMA_BASE_URL`
  (`22211ecc`).
- Unrelated blockers fixed first: production dependency upgrades (PR #296, merged as
  `e1405a9a`) and renewal of the two SECURITY-2G-C gitleaks exceptions until 2026-11-19
  (PR #297, merged through #296; approval in issue #244).
- Frontend#55 merged into Frontend `main` as `8e36a678`: the INT-201 job sets
  `ALLOW_INMEMORY_STORAGE_IN_PRODUCTION=true`.

**Boundary**: Merged to the release-candidate branch, not deployed. The Frontend
`config/integration/paired-release.json` still pins backend `63221e79`; moving it to
`fa868eac` is a separate change.

**Status**: Implemented and merged (`fa868eac`); not deployed.

---

## 2026-10-20 — HARDEN-3A: Fail-Closed Storage, LLM Provider and Socket Auth Configuration

**Decision**: Treat missing or unrecognized runtime configuration as a startup
error rather than a silent downgrade:

- An unrecognized `STORAGE_PROVIDER` throws. `NODE_ENV=production` refuses
  inmemory storage unless `ALLOW_INMEMORY_STORAGE_IN_PRODUCTION=true`.
- The release and backend compose files require an LLM provider
  (`REQUIRE_LLM_PROVIDER`; release compose defaults it to `true`).
- Socket.IO authentication is required in every environment. The
  unauthenticated bypass needs `SOCKET_AUTH_DEV_BYPASS=true` and is refused
  with `NODE_ENV=production`. `project:join` without a session `userId` is
  denied outside the bypass.

**Reason**: Forensic audit findings F6–F8 (2026-10-20). Each of these silent
downgrades produced a degraded but healthy-looking system:

- a typo'd storage provider gave non-durable storage,
- a keyless release served deterministic fallback content,
- a non-production socket accepted anonymous room joins.

**Affected systems**: `StorageFactory`, `server/src/index.ts`, new
`server/src/socket/socketAuthPolicy.ts`, both deploy compose files, CI jobs
`backend-image`, `int-201` and `composed-release`, the rollback rehearsal
script, and the authorization matrix. This supersedes the production
implication of the 2026-07-13 InMemory Storage default; that entry is
unchanged.

**Boundary**: Configuration and startup behavior only; no API or contract
shape change. CI still runs ephemeral inmemory storage and no LLM provider,
through explicit opt-ins. No API-key socket principal exists; such clients
cannot join project rooms. The Frontend repo `int-201` job needs the same
storage opt-in before the paired backend SHA moves past this change.

**Evidence**: `server/src/__tests__/harden3a.fail-closed-config.test.ts`
(two distinct projects for room joins). Targeted vitest and `tsc --noEmit`
pass. The CI jobs have not yet been run on GitHub Actions; they were only
checked locally (YAML parse and `bash -n`).

**Status**: Implemented, not yet released.

---

## 2026-10-08 — SEC-LIFECYCLE-PROTO-001 Live Patch Targets Cannot Reach Prototypes

**Decision**: `LiveUpdateEngine` follows only the blueprint's own properties
when resolving a patch `target`, and refuses the segments `__proto__`,
`constructor` and `prototype` as an error.

**Reason**: `POST /api/lifecycle/patch` passes a caller-supplied `target`
path to `LiveUpdateEngine.applyPatch`. A target of `__proto__.x` or
`constructor.prototype.x` walked off the cloned blueprint onto
`Object.prototype` and assigned to it, so any authenticated user who owns one
project could add properties to every object in the server process. This was
reproduced against the unpatched engine during the 2026-10-08 forensic audit
and was not recorded in the master audit register.

**Affected systems**: `server/src/lifecycle/live/LiveUpdateEngine.ts` and its
new regression test. Legitimate patches on existing own paths behave as
before; a patch through a missing or primitive intermediate is skipped rather
than silently reported as applied. No route, schema or Frontend change.

**Boundary**: This closes the prototype write only. The route still
authorizes against `blueprint.id` from the request body and applies patches to
a caller-supplied blueprint; that remains `AUDIT-BODY-SUPPLIED-BLUEPRINT-001`.

**Status**: IMPLEMENTED (unit-tested; no runtime deployment evidence)

---

## 2026-08-15 — WORLD-1B Changed-Design Acceptance Closes the Evidence Gap

**Decision**: Accept `WORLD-1B` as complete and remove its acceptance blocker
from `WORLD-1C`. Keep `WORLD-1C` separately scoped and unimplemented.

**Reason**: Durable blueprint version 2 explicitly reduced the deterministic
design from five mechanics to four. Execution `exec-1786788687047` completed
with `WORLD_MODEL` entities `mechanic-1` through `mechanic-4`; Studio command
`cmd-40d8b3e3-4` delivered 12 artifacts and persisted `verified` with 12 exact
receipts. The real Studio Explorer showed only those four managed interactive
entities, and the command-bar assertion printed four managed entities and
`mechanic5Swept true`.

**Affected systems**: deterministic `GameDesignerAgent` fallback, durable
acceptance blueprint, Studio delivery, and project-control authority. No
Frontend runtime, publishing, deployment, or merge.

**Boundary**: This closes design-time `WORLD-1B` acceptance only. The execution
used deterministic fallback and is not AI generation. It does not prove
canonical runtime ownership, multiplayer, performance, subjective quality, or
production readiness.

**Evidence**:
[STUDIO-DEFERRED-ACCEPTANCE_RESULT.md](./STUDIO-DEFERRED-ACCEPTANCE_RESULT.md),
implementation commit `b5f6cd636c8b4da58b96afd63131a5c7223aab1c`, execution
`exec-1786788687047`, command
`cmd-40d8b3e3-4`, and local evidence
`21-world-changed-design-sweep-verified.png` at SHA-256
`0e9d2d56cae7df4b0b84e70402d263f6b3cbe5bae2960778744e25064b101224`.

**Status**: `WORLD-1B` complete; `WORLD-1C` scoped, unblocked, and not started.

---

## 2026-08-15 — Deferred Studio Acceptance Is Evidence-Specific

**Decision**: Accept `ARTIFACT-1` and `STUDIO-2F-A` on combined authenticated
desktop, real Studio engine, and Play evidence. Keep `WORLD-1B`
`code_complete_evidence_pending` and keep `WORLD-1C` blocked because the
changed-design managed-sweep criterion was not exercised.

**Reason**: The session directly proved stable metadata replacement, real UI
and world instances, exact 12/12 receipt verification, fail-closed creator
collisions, UI recovery, creator preservation, one runtime HUD/objective, and
credential persistence across backend restart. The clean-HEAD engine runner
also rejected a forbidden UI class after a valid screen atomically. None of
those observations proves that a managed world entity disappears when a later
design removes it, and the `WORLD-1B` scope requires that exact observation.

**Affected systems**: `studio-plugin/` v1.11.2; Studio acceptance and roadmap
authority; no Frontend runtime and no external deployment.

**Boundary**: The accepted generation was deterministic fallback with no LLM
configured and is not AI generation. The evidence is local single-player
Studio behavior, not publishing, multiplayer, subjective quality, performance,
retention, or production readiness.

**Evidence**:
[STUDIO-DEFERRED-ACCEPTANCE_RESULT.md](./STUDIO-DEFERRED-ACCEPTANCE_RESULT.md),
implementation commit `710815936176a5f1f88cc7eb38b690b4bcdb7e71`, and
`npm run studio:acceptance` PASS (9/9) on that clean commit.

**Status**: Partial acceptance; one bounded `WORLD-1B` evidence gap remains.

---

## 2026-08-12 — Studio Protocol Message Identity Fix

**Decision**: Stamp every outbound Studio protocol message with `payload.projectId` and
`payload.clientId` from `StudioConnector:sendMessage`, rather than relying on individual call
sites to carry identity fields on select payloads.

**Reason**: The shared message envelope was missing identity fields the server-side protocol
handler could use to disambiguate concurrent projects and clients; the gap was structural to the
connector, not isolated to one message type.

**Affected systems**: `studio-plugin/src/services/StudioConnector.lua`;
`server/src/__tests__/studio1.plugin-contract.test.ts`.

**Boundary**: A protocol-envelope correctness fix only. It does not satisfy the operator-observed
Studio acceptance outstanding for `ARTIFACT-1`, `WORLD-1B`, or `STUDIO-2F-A`, and does not advance
the pinned runtime pair recorded in `ROADMAP_STATUS.md`. Verified structurally by the plugin
contract test; no Studio-attached run was performed.

**Status**: Complete (commit `29f54611`, not a numbered roadmap slice).

---

## 2026-08-12 — SIM-TRUTH-1: Stop Presenting Deterministic Simulation Heuristics as Measured Engagement

**Decision**: Remove `PlaytestReport.engagementScore` and the composite health/grade values
produced by `GameSimulationEngine`/`GameHealthMonitor`. Replace them with a report that separates
observed simulation facts from derived indicators and states `player: { status: "not-observed" }`
explicitly; make `/lifecycle/tick` abstain (`insufficient-evidence`) instead of substituting
defaults for missing simulation, economy, or world evidence.

**Reason**: The former `engagementScore` counted one quantity twice across two of its four
weights, initialized `engaged` to `true` unconditionally, and attributed the simulator's own
tick-stride schedule to the blueprint as a defect. `/lifecycle/tick` then substituted `?? 70` for
missing signals, letting a game nobody had simulated advance and mutate its own blueprint.

**Evidence**: Backend PR #231, audit recorded in `SIM-TRUTH-1_SCOPE.md` (baseline
`8f6e6a94599c180807deb2fc670e2cffd110417a`); reconciliation in PR #232 and #233.

**Boundary**: Removes a fabricated measurement; adds no runtime capability and does not complete
`PLAYTEST-2`. `/lifecycle/tick` still cannot progress a game as of 2026-08-12 because no
server-owned simulation, economy, or world evidence source is wired to it — recorded as a known
limitation, not fixed here.

**Status**: Complete.

---

## 2026-08-12 — PLAYTEST-TRUTH-1: Stop Presenting Heuristic Static Analysis as Measured Playtest Quality

**Decision**: Remove `PlaytestEngine`'s averaged `overallScore` and its
`production_ready`/`needs_work`/`critical_issues` classification. Report `evidenceKind:
"static-analysis"` and `runtime: { status: "not-measured" }` instead, and change the repair loop
(`RepairEngine`/`RepairPlanner`) to decide on outstanding findings rather than a numeric target.

**Reason**: One of the six averaged sub-scores (`lua`) read no findings at all — it added fixed
points for the literal presence of `pcall` or a block comment in generated source — so a generated
game could be labelled `production_ready`, and the repair loop could stop "successfully," without
any real quality signal behind that label.

**Evidence**: Backend PR #229 (audit baseline `6079392f0718066a0de6b26b3fb87765f2589ce9`), Frontend
PR #47/#48; reconciliation in PR #230.

**Boundary**: Raised outside the roadmap sequence, once every scoped roadmap item was blocked on
the paused operator Studio session or the absent Roblox Open Cloud credential surface. Does not
complete `PLAYTEST-2`; adds no runtime play session, input simulation, or visual verification.

**Status**: Complete.

---

## 2026-08-11 — ASSET-FABRIC-1: Unified Multimodal Asset Contract

**Decision**: Give the generation asset plan a versioned, typed contract, validated before
persistence and bound by lineage to the design it derives from.

**Reason**: The asset plan previously shipped on every generation unchecked, with nothing
validating its shape or tying it back to the design it was meant to describe.

**Evidence**: Backend PR #227 (`ASSET-FABRIC-1_SCOPE.md`); reconciliation in PR #228.

**Boundary**: Contract only. Nothing resolves, uploads, or materializes an asset; validation is
advisory — a malformed plan is stored unchanged and generation still passes. `ASSET-FABRIC-2` (the
actual pipeline) remains `blocked` on the same absent Roblox Open Cloud credential surface that
blocks `STUDIO-2F-B`.

**Status**: Complete.

---

## 2026-08-11 — NOVELTY-1 / NOVELTY-2: Structural Fingerprint and Cross-Generation Verdict

**Decision**: Fingerprint each generation's world model as `GameDNA` and compare it against a
project's earlier generations read from durable storage (`NOVELTY-1`); attach an explicit,
optional verdict to a generation whenever enough evidence exists to form one (`NOVELTY-2`).

**Reason**: No comparison previously existed between one generation and another — only between a
generation and its own spec — so structural repetition across generations went undetected.

**Evidence**: Backend PR #223 (`NOVELTY-1_SCOPE.md`) and PR #225 (`NOVELTY-2_SCOPE.md`);
reconciliation in PR #224 and #226.

**Boundary**: Both advisory and threshold-free. `GenerationExecution.novelty` is absent whenever no
`GAME_DNA` artifact exists, the report cannot be read, or comparison fails — absence never means
"found distinct." Only exact fingerprint equality counts as a repeat; all eight promotion criteria
for a similarity threshold (`NOVELTY-2_PROMOTION_CRITERIA.md`) remain unsatisfied.

**Status**: Complete.

---

## 2026-08-11 — AGENT-SAFETY-1: Observe / Plan / Propose / Execute Permission Model

**Decision**: Require every runtime agent to declare an authority tier (Observe/Plan/Propose/
Execute) and whether it may delegate; refuse a delegated call before the callee runs whenever the
caller may not delegate, the callee is not pipeline-reachable, or the callee outranks the caller.

**Reason**: Runtime agents had no declared authority boundary, so nothing prevented one agent from
invoking another beyond its intended scope.

**Evidence**: Backend PR #221 (`AGENT-SAFETY-1_SCOPE.md`); reconciliation in PR #222.

**Boundary**: The platform's own (non-agent) calls remain unrestricted. No agent currently claims
`execute` authority, and validation refuses any that does.

**Status**: Complete.

---

## 2026-08-10 — SECURITY-REVIEW-A2: Hardening the Advisory Luau Reviewer

**Decision**: Bind every Luau review to the content hash of the bytes it actually read, with
explicit `pass` / `finding` / `not_applicable` / `not_inspected` states, so the reviewer can no
longer report a pass over code it never read. Extend rule coverage to RemoteFunction handlers,
runtime code compilation, client-chosen player identity, and client-chosen HTTP targets.

**Reason**: The prior reviewer could report a clean result without having actually inspected the
code in question.

**Evidence**: Backend PR #216; reconciliation in PR #217.

**Boundary**: Still advisory — a finding never negates generation, delivery, or release. A blocking
gate remains the separate `SECURITY-REVIEW-B` delivery, `blocked` until all seven promotion
criteria in `SECURITY-REVIEW-B_PROMOTION_CRITERIA.md` hold.

**Status**: Complete.

---

## 2026-08-10 — ARTIFACT-CONTRACT-2, and ARTIFACT-1 Evidence State

**Decision**: Give every newly produced durable artifact a schema version, owning project,
canonical content hash, producer identity, and dependency lineage (`ARTIFACT-CONTRACT-2`).

**Reason**: Without a content-identity envelope, a validation or security report could not name
the exact bytes it read, and the repair path was carrying a security review of old Lua onto newly
regenerated Lua — the incoherent state this contract exists to prevent.

**Evidence**: Backend PR #214 (`ARTIFACT-CONTRACT-2_SCOPE.md`); reconciliation in PR #215.

**Boundary**: Historical artifacts carry no envelope and are held to none; no database migration
was required, because the column is already JSONB. Separately, `ARTIFACT-1` (backend PR #199,
merged 2026-08-09) remains `code_complete_evidence_pending`: it gives delivered metadata a
deterministic Studio identity so regeneration replaces rather than accumulates instances, but the
change is plugin Lua with no Lua test harness in this repository, and no Studio-attached run has
confirmed the replacement behavior.

**Status**: `ARTIFACT-CONTRACT-2` complete; `ARTIFACT-1` code_complete_evidence_pending, pending
the same operator Studio session as `WORLD-1B` and `STUDIO-2F-A`.

---

## 2026-08-10 — AGENT-CONTRACT-1: Versioned Definitions for Every Runtime Agent

**Decision**: Give every runtime agent one versioned, server-owned definition stating what it
produces, whether it may fall back, and how hard it retries; consult every policy field from
execution, pipeline validation, or a reconciliation that runs outside the test suite.

**Reason**: Agent behavior — fallback eligibility, retry policy — was previously implicit in code
rather than declared and centrally enforced.

**Evidence**: Backend PR #212 (`AGENT-CONTRACT-1_SCOPE.md`); reconciliation in PR #213.

**Boundary**: Foundation only. `title` is a human-readable label nothing reads. Timeout, cost, and
input-token ceilings are recorded as gaps, not declared, because nothing enforces them yet.

**Status**: Complete.

---

## 2026-08-09 — WORLD-1A (Complete) and WORLD-1B (Evidence Pending)

**Decision**: Derive a semantic world model from generated content and compare two artifacts
against each other rather than an artifact against its own spec (`WORLD-1A`); materialize that
model at design time into Studio under `ReplicatedStorage.AIStudioArtifacts` rather than
`Workspace` (`WORLD-1B`), so it cannot become a second playable world.

**Reason**: No structural cross-artifact check previously existed. Materializing the world model
directly into `Workspace` would have made an unobserved materializer the sole source of the
runtime world, with no safety net.

**Evidence**: Backend PR #207 (`WORLD-1A`) and PR #209 (`WORLD-1B`, `WORLD-1B_SCOPE.md`);
reconciliation in accompanying docs PRs.

**Boundary**: `WORLD-1A` is non-canonical, unmaterialized, and advisory. `WORLD-1B` is
contract-tested but not Studio-verified; canonical ownership (`WORLD-1C`) is `blocked` until
operator-observed `WORLD-1B` acceptance exists, because the switch would remove the Lua safety net
that currently guarantees a world exists.

**Status**: `WORLD-1A` complete; `WORLD-1B` code_complete_evidence_pending; `WORLD-1C` blocked.

---

## 2026-08-09 — PIPELINE-1A and PIPELINE-1B: Server-Owned Plan and Durable Validation Artifact

**Decision**: Make the generation plan server-owned versioned data that a client request may only
narrow (`PIPELINE-1A`); record deterministic validation findings as a durable typed artifact
instead of raising an exception (`PIPELINE-1B`).

**Reason**: The generation plan and its validation result were previously ephemeral and
request-shaped rather than durable, auditable data.

**Evidence**: Backend PR #203 (`PIPELINE-1A`) and PR #205 (`PIPELINE-1B`); reconciliation in
accompanying docs PRs.

**Boundary**: The playability contract stays blocking; UI materializability is advisory.
`TesterAgent` is deliberately not wired into `PIPELINE-1B`, because a checklist of `pending` tests
recorded as a validation report would read as a clean result for work that never ran. Conditional
stages (`PIPELINE-1C`) remain `unscoped`.

**Status**: Complete.

---

## 2026-08-09 — PROVIDER-1A and PROVIDER-1B: Truthful AI Provider Configuration and Fallback Provenance

**Decision**: Make explicit AI-provider requests resolve or fail visibly (`requested`/
`unsatisfied`) instead of silently returning `provider: null` and falling through to a hardcoded,
fully-playable fallback game (`PROVIDER-1A`, backend PR #193, merged 2026-08-08). Extend that
provenance tracking to cover deterministic substitution _after_ a successful provider call — an
unparseable response or a missing required key previously repaired itself from canned content
without recording that this happened (`PROVIDER-1B`, backend PR #200).

**Reason**: A misconfigured deployment (`LLMProviderFactory.createByName()` missing `ollama`/
`openrouter` branches) could previously present a canned, hardcoded game as an AI generation with
no durable record that no real provider was used.

**Evidence**: `PROVIDER-1A` verified by 1061 passing backend tests plus 34 provider-selection and 5
provenance tests; `PROVIDER-1B` closes the parser/repair-substitution gap `PROVIDER-1A` did not
cover.

**Boundary**: No Studio-attached live run of a provider-backed generation was performed for
`PROVIDER-1A`; `REQUIRE_LLM_PROVIDER` is not yet enabled in the release image; auto-detection still
defaults to the hardcoded `llama3` model. Recorded as remaining debt, not silently changed.

**Status**: Complete.

---

## 2026-08-08 — REPAIR-1 Completion (Backend 1A/1B/1C and Frontend UI)

**Decision**: Treat `REPAIR-1` as complete across both repositories: the backend's three
sub-phases (1A real artifact-applying repair, 1B Studio redelivery, 1C durable delivery/rollback
audit trail) plus the Frontend Integrate-stage repair panel that surfaces them.

**Reason**: `RepairEngine`/`RepairExecutor` previously simulated improvement
(`simulateImprovement()`) without touching Lua source, and no Frontend surface existed to trigger,
redeliver, or roll back a repair.

**Evidence**: Backend PR #185 (1A), PR #187 (1B, merged `6ec42d55a74bab0a9001d7e66c02795f01b41886`),
PR #189 (1C, merged `558f9e6f5cc80e3ae9e29cafdd15ce6a33addd0f`); Frontend PR #40 (merged
`6c1458d836244f2b720f361a78c2ab13f1682f74`).

**Boundary**: No live Studio-attached end-to-end run was performed for the Frontend repair panel
itself — verified by contract, parser, type, and build checks only.

**Status**: Complete.

---

## 2026-08-06 — Exact Runtime Pair Authority

**Decision**: Define the current executable release pair as backend
`23e23c1c6733f0b3c52ff4f90fc6123b74c0cf72` and Frontend
`e89f93d88a3c181b65769641e1a586c86827a6c5`. Backend release integration owns
the Frontend pin; Frontend `config/integration/paired-release.json` is the
single backend-pin authority for its production, clean-clone and PostgreSQL
restart workflows.

**Rationale**: Independent hard-coded workflow pins had drifted to older
commits. Runtime identities are distinguished from subsequent control-only
commits so the two repositories do not require impossible circular commit
self-reference.

**Next gate**: Run both reciprocal protected contracts on the exact pair, then
continue to a fresh post-PR-174 Roblox runtime playtest. No external production
deployment is claimed.

---

## 2026-08-06 — STUDIO-ACCEPT-1 Closure and Runtime Priority

**Decision**: Accept the real Roblox Studio desktop evidence recorded under
issue #170 as completion of the canonical generated-artifact delivery gate.
Preserve static playtest as preflight-only and select authoritative
Studio-attached Roblox runtime evidence as the next product-critical phase.

**Evidence**: Backend `3230d2368ed781043fe9f3520c0d3de3836ec3bb`,
plugin bundle SHA-256
`86e102b663d48925f9e313248761bb2d91d7e0794252f6c04e50496d8ba05696`,
project `proj-00f43b57-b`, execution `exec-1785976885787`, command
`cmd-eef6e7bd-a`, eight exact receipts, Roblox Studio `0.733.0.7330989`,
plugin `Verified`, and backend `artifactVerified=true`.

**Dependency order**: Runtime playtest evidence precedes artifact-applying
repair and revalidation. Project sync hardening (#168 and Frontend #32) remains
valid lower-priority backlog and does not replace this product-critical path.

**Boundary**: This decision does not claim native asset upload, autonomous
repair, external deployment, or resolution of non-blocking Studio diagnostics.

**Status**: Complete evidence closeout; runtime playtest planning next.

---

## 2026-07-31 — REL-202 DATA-202 Release Evidence Closeout

**Decision**: Treat the already promoted
`release/cutover-1e-candidate` branch as the canonical backend release
reference and record the DATA-202 pair without performing a second branch
promotion. The current promoted merge is
`a33a8c30588f1e4705d27856e61d839c8efd42ac`; its file tree matches validated
source head `010532f0b162097c8a645b1dc07c89081d25cb99`. The canonical Frontend contents
remain `9495b696cf22c84cf61375f7df22e5ac5907cc3c`.

**Evidence**: CI Pipeline #1073 (`30667404383`) passed the full protected chain,
including PostgreSQL Restart E2E, backend image, 40/40 Frontend production
contract, composed HTTPS release, promoted-baseline integrity, rollback
rehearsal, post-removal invariants and Merge Gate. The contract artifact is
`8807497716` with digest
`sha256:abb2794feaa4290c9acc1570dc9890888bf8dc26807a11db68ada1196748b3b0`;
the composition artifact is `8807508318` with digest
`sha256:447e3b0f46d4299c0c54e1a2c499e1f855d33161ea45b4e88574a1a51563f64e`;
the promotion-integrity artifact is `8807532441` with digest
`sha256:c1d5310a7d03f7fbace0af0de6d044c2383068af4b48c4ef40de6f4cc31ad034`.

**Deployment boundary**: These artifacts prove the exact CI release
composition. They do not prove external image publication, production database
backup, remote TLS/host configuration, or post-deployment smoke checks. Those
production checklist items remain unchecked until executed against the target
environment.

**Rollback**: Preserve
`backup/default-before-cutover-1e@91a1626d080a4bc22ce20648c4ff10481ae6e299`
and the independently deployable backend/Frontend artifacts. Do not use the
removed historical combined stack.

**Status**: Documentation-only closeout tracked by issue #142. No runtime,
schema, contract, Frontend pin, branch topology or deployment mutation.

---

## 2026-07-28 — HARDEN-2A / DOC-201 Active Auth and Release Authority

**Decision**: Keep storage-backed opaque sessions and the independent backend /
standalone Frontend release topology as the only current auth and deployment
contract. The current project-control, authentication, deployment-guide, and
deployment-checklist files must state the actual `Secure`, `HttpOnly`,
`SameSite=Lax`, host-only cookie policy and scoped paths. Current claims must
link to native auth tests, the composed HTTPS verifier, and protected INT-201
evidence.

**Historical preservation**: Retain July 16 decision text as dated evidence, but
mark its signed-token/cryptographic terminology, incorrect strict cookie
attribute, embedded Frontend, and combined-Docker claims as superseded.
Historical wording is not current runtime or release guidance.

**Executable guard**: The existing HARDEN-2A auth-contract test scans the
authoritative file set for obsolete signed-token, signing-secret,
cryptographic-validation, and strict-site cookie claims. It also requires
supersession banners on the retained conflicting July 16 sections.

**Status**: Implemented under issue #49. Protected CI and review remain the
merge acceptance gate.

---

## 2026-07-28 — HARDEN-2A / INT-201 Protected Cross-Repository Contract

**Decision**: Protect the existing Frontend 40-check integration suite in both repositories with immutable cross-repository pins. Each job checks out the exact proposed source SHA, builds the backend-only production image, starts it with `NODE_ENV=production`, and runs the canonical Frontend contract. Both Merge Gates depend on their local contract job, so either repository blocks an incompatible auth, ownership-isolation, realtime, generation, module, or guarded Studio-sync change.

**Exact paired baseline**: Backend `b30be04ce3c5458902561472d371f753b28f08c5`; Frontend `739b43cbc5f991c1852e80b30fe38c0e7c02d681`. The backend workflow also replaces the earlier CUTOVER-1B Frontend pin in active composed-release and promoted-baseline checks. Historical CUTOVER evidence retains its original SHA.

**Evidence contract**: Every contract run records the exact backend and Frontend SHAs, explicit production runtime configuration, expected/completed check counts, per-check durations, final status, E2E output, health response, image inspection, and backend logs. The Frontend implementation merged through PR #16; post-merge run #72 passed 40/40 checks and Merge Gate, and artifact `8683827461` has digest `sha256:72e479cca3325067734dc1e61119ee00b81f52929342720e9bbd874620cf3761`. Backend PR #48 merged as `b30be04ce3c5458902561472d371f753b28f08c5`; post-merge CI run #307 passed every protected job, and contract artifact `8684538568` has digest `sha256:0babbaf1239615e15479a4adbbcc5f5745965632fb3417c06bc2ee9a70c3c0a9`.

**Security boundary**: The backend intentionally bypasses REST and Socket.IO authentication when `NODE_ENV !== production`. Development-mode runs remain useful for feature work but cannot prove authentication or cross-user isolation and do not satisfy INT-201. The in-memory provider is explicit for this short-lived authorization contract; PostgreSQL restart durability remains a separate required backend job.

**Status**: Complete and post-merge verified in both repositories. Frontend issue #15 and backend issue #47 are closed.

---

## 2026-07-28 — HARDEN-2A / SEC-201 Cookie-Only Browser Authentication

**Decision**: Keep the existing storage-backed opaque-session architecture and make the browser contract genuinely cookie-only. Register, login, and refresh continue to set scoped httpOnly cookies but return only non-secret user/session metadata. Do not introduce a signed-token format or a second Frontend transport.

**Refresh protection**: Generate 256-bit random refresh credentials, persist only SHA-256 digests, and maintain a digest-keyed lookup record. Refresh consumes the old digest index and access session synchronously before creating the replacement, so the same credential cannot be replayed in-process. Existing plaintext refresh records are converted after storage hydration and flushed before the server accepts traffic.

**Cookie policy**: Preserve the verified production contract: `Secure`, `HttpOnly`, `SameSite=Lax`, host-only; access path `/` for REST and Socket.IO, refresh path `/api/platform/auth/refresh`. Explicit Bearer input remains for non-browser tooling, body refresh input remains a compatibility fallback, and API-key clients are unchanged.

**Compatibility**: The standalone Frontend already uses `credentials: "include"` and reads only the returned user, so its login/register/refresh flow requires no transport change. Logout, `/auth/me`, REST middleware, and Socket.IO use the same access-session validation as before.

**Evidence**: Four native HARDEN-2A tests cover credential-free production responses, cookie attributes, digest-only storage, direct lookup, legacy migration, successful rotation, old-credential replay rejection, `/auth/me`, and authoritative terminology. The composed HTTPS release verifier now performs register/login/refresh body checks and refresh replay rejection in addition to existing REST and Socket.IO checks.

**Status**: Complete under closed issue #45 and merged backend PR #46.

---

## 2026-07-28 — TECH-AUDIT-2 Baseline and Corrective Sequence

**Decision**: Establish backend `a2f596dcb03d92791f96d1b217bf33a534eeddcb` and standalone Frontend `1036c3ef9705d145cb9700cd14268a33d2abdd58` as the first official two-repository technical audit baseline. Replace unsupported manual health/debt scores and “all features complete” as current planning signals with executable evidence and the TECH-AUDIT-2 feature/debt matrices.

**Evidence**: Backend protected checks pass with 61 test files and 672 tests plus one skip. Frontend TypeScript, seven native tests, build, SSR image, and responsive QA pass; all 40 production-mode cross-repository integration checks pass locally. Static audit found 46 real backend subsystems versus 32 modeled domains, four reported architecture cycles with a successful CLI exit, credentials returned in auth JSON despite httpOnly cookies, Frontend Studio verification hardcoded false, simulated autonomous phases, unprotected Frontend lint/format failures, and asynchronous PostgreSQL acknowledgement semantics.

**Terminology correction**: Production auth validates random opaque
storage-backed sessions, not self-contained client-verifiable tokens. Historical
signed-token wording records earlier intent and is not proof of the current
credential format. SEC-201 subsequently removed reusable credentials from
browser response bodies and protected refresh persistence/rotation.

**Ordered response**: Execute HARDEN-2A → ARCH-2B → FRONTEND-2C → RUNTIME-2D → DURABILITY-2E. Treat STUDIO-2F native assets/GUI/place work as optional expansion. Keep F-12 collaborative development deferred until authorization, runtime ownership, and durability gates pass.

**Preservation**: The audit changes documentation and planning only. It does not alter API/runtime behavior, dependencies, release topology, Frontend ownership, the canonical `PlanExecutor`, the Studio command/receipt protocol, protected branches, or repository history.

**Deliverables**: `docs/02-audits/technical-v2/{EXECUTIVE_AUDIT,MODULE_REGISTRY,FEATURE_MATRIX,ARCHITECTURE_GAP_REPORT,TECHNICAL_DEBT,ROADMAP_v2_UPDATE,SPRINT_BACKLOG}.md`.

**Status**: Complete. HARDEN-2A is next.

---

## 2026-07-28 — CLEANUP-1D Post-Removal Repository Verification

**Decision**: Complete the cleanup sequence with a focused, zero-deletion verification stage based on protected default `9a728661ee7b0a635af78da56a5d147b296dc23c`.
**Reason**: CLEANUP-1C removed the legacy web client, but older architecture helpers and three broad repository snapshots still modeled or listed the retired root. Leaving those contradictions would let agents and tooling recommend invalid paths even though production release gates were clean.
**Implementation**: Upgrade the existing cleanup inventory/verifier to schema v4 for the exact implementation stage, then schema v5 for the permanent steady-state guard; recognize only `server/src` and `studio-plugin/src` as local source zones; forbid root `src/` in static, runtime, generation, lint, and staged-file checks; retire the `@/` alias; index Studio Luau alongside backend TypeScript; generate deterministic tracked-path inventories; classify historical, negative-guard, Studio-relative, and Roblox-artifact-relative references; retain protected invariant evidence as a Merge Gate dependency without freezing future reviewed changes to the historical implementation diff.
**Preservation**: No deletion, dependency, lockfile, backend API, authentication, storage, generation output/API behavior, Studio protocol, Frontend identity, release topology, protected default, or rollback-reference change.
**Rollback**: Revert the focused CLEANUP-1D commit. CLEANUP-1C and all independently verified release artifacts remain intact.
**Status**: Complete. PR #42 merged as `f924079995059d9b86a5caaaf6364cb7b4879881`; pre-merge run #295 and post-merge run #296 passed, post-merge artifact `8679552100` has digest `sha256:a8fa2cea2192b4f69471926521678307a0409e3a053c699f5783fdbfb04aa14c`, and issue #41 is closed.

---

## 2026-07-28 — CLEANUP-1C Legacy Frontend Physical Removal

**Decision**: Execute the first deletion-authorized cleanup wave only after CLEANUP-1B was protected, verified, merged, and closed out. Reuse the single CLEANUP inventory and verifier; remove the exact classified embedded frontend surface and only direct packages already proven to have no active consumers.
**Exact baseline**: Protected default `release/cutover-1e-candidate` at post-CLEANUP-1B closeout commit `85a2fa8d512738e6d02ffae42da77af7a27db6fc`; CLEANUP-1B merge `703fe0fbcfcb8706506e9351af1fe7874a1337f0`; canonical standalone Frontend `kazakovak2001-lgtm/Frontend@1036c3ef9705d145cb9700cd14268a33d2abdd58`.
**Implementation**: Delete all 168 tracked root `src/` files, `index.html`, root TypeScript/Vite/Tailwind/PostCSS configuration, and the three broken archival combined-deployment files (`Dockerfile`, `deploy/docker-compose.yml`, and `deploy/nginx.conf`): 176 paths total. Remove five legacy-only runtime and seven legacy-only development direct package declarations, regenerate `package-lock.json`, retain `socket.io-client`, and make root `src/` a forbidden architecture root. The existing production-readiness audit now checks the canonical Studio plugin instead of the removed `src/shared` directory.
**Machine contract**: Schema v3 requires the exact baseline-relative `D`/`M`/`A` path and status set, historical SHA-256/size evidence for every deletion, no remaining repository consumer for any removed direct package, synchronized package/lockfile root maps, unchanged backend commands and Vitest scope, unchanged protected files, zero active-release legacy reference violations, and `legacy-frontend-audit` in the protected Merge Gate.
**Preservation**: The canonical backend, Studio plugin, standalone Frontend identity, active backend/composed deployment files, PostgreSQL-only root `docker-compose.yml`, CUTOVER evidence, promoted default, and pinned rollback reference are not modified. `_inventory_raw.txt` and `ProjectStructure.txt` remain for the explicit CLEANUP-1D inventory/documentation refresh.
**Verification**: A clean npm 10.9.8 install, local typecheck, architecture, boundaries, lint, formatting, 60 passing Vitest files / 666 passing tests, repository validation over 1,085 files, and backend build passed. A negative control proved that temporary reintroduction of root `src/` fails architecture validation as `forbidden-root`. Schema-v3 baseline-diff audit on the implementation tree passed with 188 exact changes, 176 removals, 12 pruned direct packages, synchronized package-lock root maps, and zero active-release legacy reference violations. PR #39 implementation head `600f17e8826da3a9d830760964b546d98674b75d` passed protected CI run `30329606556` (#289), Studio Plugin Package run #26, and Merge Gate. The first backend-image attempt encountered a transient Docker Hub timeout while pulling `docker/dockerfile:1`; retrying the exact job without a source change passed. Evidence artifact `8676923623`, named `cleanup-1c-physical-removal`, has digest `sha256:a6006b891305ccc9ac00fe662b5dbc8e4a9bce4fe731e18991eadfec28920b15`. Final PR head `3c977e756653f13e31ab622822639388f791e68f` passed CI run `30329991563` (#290), Studio Plugin Package run #27, and Merge Gate; evidence artifact `8677050249` has digest `sha256:e944bf32918b3aedf09ff591f0e76e56e62068d68710150f7b37fb3fc696d566`. PR #39 merged as `1bc54753783610827750dbb11689c0fb24620923`; post-merge push CI run `30330505927` (#291) passed the protected default-branch release, integrity, cleanup-audit, and Merge Gate sequence. Post-merge evidence artifact `8677218198` has digest `sha256:b7693a9fac74b6e6615b5ba277e98ccb8575d21147e381d9ebcb5e400c89f74f`. Issue #37 is closed as completed.
**Rollback**: Revert the focused CLEANUP-1C pull request to restore every deleted path and direct declaration from exact baseline `85a2fa8d512738e6d02ffae42da77af7a27db6fc`. Executable production rollback continues to use the independently verified CUTOVER-1A backend and CUTOVER-1B Frontend artifacts.
**Status**: Complete. CLEANUP-1D is now the next non-deletion post-removal verification stage.

---

## 2026-07-28 — CLEANUP-1B Legacy Frontend Tooling Decoupling

**Decision**: Remove the frozen root React/Vite frontend from active backend development, build, typecheck, test, and architecture-tooling paths before authorizing physical deletion. Reuse the CLEANUP-1A inventory/verifier, existing backend scripts, Vitest, domain firewall, CUTOVER release inventory, and protected Merge Gate; do not create parallel tooling.
**Baseline**: Protected default `release/cutover-1e-candidate` at CLEANUP-1A merge `99b0de4a3b493d1e1fa98173deea8fae59d57842`; canonical standalone Frontend `kazakovak2001-lgtm/Frontend` at release commit `1036c3ef9705d145cb9700cd14268a33d2abdd58`; frozen legacy source inventory 168 files.
**Implementation**: Root `dev`, `build`, `preview`, and `typecheck` now delegate to canonical backend operations. Existing Vitest receives an explicit backend-only config shared by normal and PostgreSQL acceptance runs, so it no longer loads root `vite.config.ts` or discovers frozen frontend tests. Architecture validation reports `server/src`, `studio-plugin/src`, and the external standalone Frontend as canonical while retaining backend cross-boundary and deprecated-runtime checks.
**Preservation**: The evolved cleanup verifier permits only the focused tooling/documentation file set and requires no change to root `src/`, legacy entry/config/deployment files, PostgreSQL-only compose, stale inventories, dependency declarations, `package-lock.json`, backend domain firewall, active release topology, or rollback references. `socket.io-client` remains retained for composed-release verification.
**Verification**: PR #35 implementation commit `12b2009f244caa77c8cfc21d9fd51c29afa519b1` passed protected CI run `30327076703` (#282): TypeScript, architecture, boundaries, lint, formatting, backend tests, PostgreSQL restart, backend image, composed HTTPS release, promoted baseline integrity, repository validation, CLEANUP-1B evidence, commitlint, Studio plugin packaging, and Merge Gate. Evidence artifact `8676095415`, named `cleanup-1b-tooling-decoupling`, has digest `sha256:dc455ca74bdd823584eabc0b2de55adf3efd9b472dc1084d958408e5b30745d6`. PR #35 merged as `703fe0fbcfcb8706506e9351af1fe7874a1337f0`; post-merge push CI run `30327587217` (#284) passed the default-branch release, rollback, cleanup-audit, and Merge Gate sequence. Post-merge evidence artifact `8676270323` has digest `sha256:5d14de17c49751392d009021dc9a7b14605447ae72d44e24414848d3331169ec`.
**Safety boundary**: `currentStageDeletionAuthorized=false`. CLEANUP-1C is the first deletion-authorized stage and remains blocked until CLEANUP-1B is verified and merged. PR #1 remains prohibited from direct merge.
**Rollback**: Revert the focused CLEANUP-1B pull request. CLEANUP-1A, active release artifacts, the protected default, the pinned rollback reference, and every legacy file/dependency remain available.
**Status**: Complete. CLEANUP-1C is now the next separately reviewed, deletion-authorized stage.

---

## 2026-07-27 — CUTOVER-1C Composed HTTPS Release

**Decision**: Compose the independently verified backend and standalone Frontend release artifacts behind one HTTPS origin. Reuse the existing Express API, Socket.IO server/client, cookie authentication, PostgreSQL storage, and Frontend adapters; do not introduce parallel transport or auth layers.
**Exact inputs**: Backend baseline `2bae4a1299e1094a5d3c3818adb158dbc1b26c77`; verified implementation head `8bee44a284244033d73637b3e3cc4bddf72af035`; exact Frontend release commit `1036c3ef9705d145cb9700cd14268a33d2abdd58`.
**Implementation**: `deploy/docker-compose.release.yml` composes PostgreSQL, backend, standalone Frontend, and an HTTPS Nginx proxy. HTTP and Socket.IO share one production-origin policy derived from `FRONTEND_URL`. Health checks use the Node runtime already present in both minimal images. The acceptance harness verifies secure host-only cookie attributes, authenticated REST, unauthenticated Socket.IO rejection, and authenticated polling-to-WebSocket upgrade.
**Verification**: CI run `30312627413` (#219) passed TypeScript, ESLint, Prettier, full tests, PostgreSQL restart E2E, backend image, repository validation, commitlint, Composed HTTPS Release, and Merge Gate. Evidence artifact `8670986116`, named `cutover-1c-composition-8bee44a284244033d73637b3e3cc4bddf72af035`, has digest `sha256:6a941900d9b73bca852d1fe071f148d6ac19eae151b414a9e7f99aa3ad39b57a`.
**Acceptance result**: Frontend health 200, backend health 200, SSR document 200, allowed CORS preflight 204, disallowed origin 403, authenticated `/api/platform/auth/me` 200, unauthenticated Socket.IO rejected, authenticated Socket.IO connected through polling and upgraded to WebSocket, and cookies remained `Secure`, `HttpOnly`, `SameSite=Lax`, and host-only.
**Rollback**: Revert focused PR #25. CUTOVER-1A and CUTOVER-1B remain independently deployable; the prior combined `Dockerfile`, `deploy/nginx.conf`, `deploy/docker-compose.yml`, and frozen root `src/` remain unchanged. No legacy dependency was pruned in this slice.
**Remaining gate**: Prepare release-baseline promotion, complete runtime dependency inventory, rehearse rollback, and remove the legacy frontend only in a separately reviewed cleanup change. Do not merge PR #1 directly.
**Status**: Verified; ready for focused PR merge.

---

## 2026-07-24 — CORE-1a Durable Project Boundary

**Decision**: Use one configured `StorageProvider` for server bootstrap, authentication, users, projects, generation history, and API keys; do not create route-local in-memory project state in production.
**Reason**: The previous project router instantiated its own `InMemoryStorageProvider`, so configured PostgreSQL persistence was bypassed. Authentication and user state also reset independently, making persistent project ownership unusable after restart.
**Implementation**: The server now runs migrations and hydrates storage before listening. `STORAGE_PROVIDER=postgres` requires `DATABASE_URL` and fails startup instead of quietly falling back to cache-only mode. Identity/session/user/project/history records use the configured provider, and shutdown flushes accepted writes. Project endpoints require an authenticated owner and accept only editable fields.
**Contract review**: The standalone frontend already sends credentials and normalizes `type`/`gameType` and `progress`/`qualityScore`, so no parallel adapter, page, or legacy frontend change was added. Anonymous project access and caller-supplied generation ownership were intentionally removed.
**Verification**: Clean Node.js 22 / npm 10 `npm run ci` passed with 62 test files / 709 tests. A live HTTP smoke flow verified owner creation/listing and 403/401 isolation behavior.
**Remaining gate**: CORE-1b must persist blueprints, executions, and chat, then prove PostgreSQL restart durability before Workspace work begins.
**Status**: Implemented; pending focused pull request review.

---

## 2026-07-24 — Portable CI Baseline

**Decision**: Use Node.js 22.12+ with npm 10+ as the supported runtime baseline, remove all tracked generated `node_modules/` files, and synchronize each repository lockfile before progressing to CORE-1.
**Reason**: GitHub Actions and clean checkouts failed at `npm ci` because both lockfiles were out of sync. The backend additionally committed platform-specific dependency artifacts, which made Linux checkouts non-portable and caused repository validation to scan dependencies.
**Implementation**: Added `.nvmrc` and package engine declarations, updated backend CI and Docker runtime to Node.js 22, refreshed both lockfiles with npm 10, formatted the inherited backend baseline, and removed 9,386 tracked dependency files while preserving `.gitignore` protection.
**Validation policy**: Security validation continues to block private keys, connection strings, GitHub/OpenAI-style credentials, and production-source credential literals. It now permits low-confidence credential vocabulary only in non-production documentation, test fixtures, and environment templates; this behavior is covered by dedicated validator tests.
**Verification**: Clean Node.js 22 / npm 10 `npm ci` and full backend `npm run ci` pass with 61 test files and 706 tests. Standalone frontend clean install, TypeScript check, and production build also pass.
**Status**: Merged and verified on the active integration branch. CORE-1 is unblocked.

---

## 2026-07-24 — Standalone Frontend Cutover

**Decision**: Make `kazakovak2001-lgtm/Frontend` the sole target web client for Roblox AI Studio. Freeze the embedded React/Vite application in this repository's root `src/` directory as a migration inventory; do not add new features or parallel integrations there.
**Reason**: Maintaining two active frontends would duplicate routes, services, API contracts, and Workspace behavior. The standalone frontend already owns the connected REST/Socket.IO adapter and must become the single presentation layer.
**Implementation direction**: Follow the ordered cutover sequence recorded in `FRONTEND_CUTOVER.md`: governance/CI, real persisted project data and contracts, workflow-oriented Workspace, Studio validation, then isolated legacy removal.
**Dependency discovered**: The repository tracks generated `node_modules/` content, so a Linux CI install changes platform-specific files and the repository validator scans dependencies. `CI-BASELINE-1` must be completed before CORE-1; it will be isolated because removing tracked generated files is a large destructive cleanup.
**Branch decision**: Treat `feature/plugin-merge` as the active integration baseline. Its large PR into `standing-pentaceratops` requires a dedicated release plan; do not mix routine work into that merge.
**Preservation**: Backend domains, API routes, Socket.IO events, and `studio-plugin/` remain the canonical implementation. Legacy frontend code is retained only until migration gates are proven.
**Status**: Active.

---

## 2026-07-16 — Autonomous Pipeline Real-Time Integration

**Decision**: Reuse existing PipelineEventEmitter + Socket.IO bridge for autonomous pipeline events. No parallel event system.  
**Reason**: The AutonomousOrchestrator executed 11 phases without emitting events, making workspace components (AgentBoard, PipelineStatusBar, CostMonitor) blind to autonomous progress. The existing event infrastructure already handled all needed event types.  
**Implementation**: Injected PipelineEventEmitter via constructor DI into AutonomousOrchestrator. Added emit calls in executePhases() for step.started/completed/failed and pipeline.started/completed/failed. Frontend: added step.failed subscription to usePipelineStream. AutonomousPipelinePanel uses Socket.IO as primary (via usePipelineStream isConnected) with HTTP polling as fallback.  
**Files modified**: AutonomousOrchestrator.ts, autonomous.ts (route), index.ts (1 line), usePipelineStream.ts, AutonomousPipelinePanel.tsx  
**Preservation**: Non-autonomous pipelines (GameGenerationService, PlanExecutor) unchanged. No new Socket.IO event names. No duplicate event system.  
**Status**: Complete.

---

## 2026-07-16 — Final Verification & Release Report (Task 11)

> **Superseded by DOC-201 (July 28, 2026):** The verification labels and
> combined-release files below describe the removed embedded product baseline.
> Current auth uses storage-backed opaque sessions, and current release evidence
> comes from the independent backend/Frontend images and protected INT-201 gate.

**Decision**: Complete final validation of all hardening tasks and generate release documentation (RELEASE_HARDENING_REPORT.md, V1_RELEASE_NOTES.md, SECURITY_FINAL_AUDIT.md, V1_RELEASE_CHECKLIST.md).  
**Reason**: All 10 implementation tasks are complete. Final verification confirms all security fixes work correctly and no regressions were introduced. The project needs formal release documentation before declaring production-ready.  
**Verification Results**:

- TypeScript compilation: ✅ Pass (0 errors)
- Vite production build: ✅ Pass (20.47s)
- Full test suite: 653/654 pass (1 pre-existing failure in ProductionAuditService unrelated to hardening)
- Bug condition exploration tests: 7/7 pass (all 8 bug categories resolved)
- Preservation property tests: 42/42 pass (no regressions)
- Security verification: bcrypt ✅, httpOnly cookies ✅, JWT validation ✅, Socket.IO auth ✅, public auth routes ✅, no localStorage tokens ✅
- Infrastructure verification: Dockerfile ✅, nginx.conf ✅, docker-compose.yml ✅, backup script ✅, migration runner ✅

**Files created**: `RELEASE_HARDENING_REPORT.md`, `V1_RELEASE_NOTES.md`, `docs/SECURITY_FINAL_AUDIT.md`, `docs/V1_RELEASE_CHECKLIST.md`  
**Files modified**: `docs/00-project-control/CURRENT_STATE.md`, `docs/00-project-control/ROADMAP_STATUS.md`, `docs/00-project-control/DECISION_LOG.md`  
**Release Readiness Score**: 9/10  
**Status**: Complete. Project is READY for production release.

---

## 2026-07-16 — Production Infrastructure (Task 10)

> **Superseded by DOC-201 (July 28, 2026):** The root `Dockerfile`,
> `deploy/nginx.conf`, and `deploy/docker-compose.yml` described below were part
> of the removed, non-executable embedded stack. Current deployment uses
> `Dockerfile.backend`, the standalone Frontend image,
> `deploy/docker-compose.release.yml`, and `deploy/release/nginx.conf`.

**Decision**: Add production deployment infrastructure including Dockerfile, automatic migration runner, nginx reverse proxy, database backup script, and Docker Compose orchestration.  
**Reason**: The project had no containerization, no automated schema management, no reverse proxy configuration, and no backup strategy. These are required for production deployment (Bug 1.8).  
**Implementation**:

- Multi-stage Dockerfile (Node.js 20 alpine builder → minimal production image with non-root user)
- Migration runner (`migrationRunner.ts`) with `schema_migrations` tracking table, transactional migration application, invoked on server startup
- Nginx reverse proxy config with WebSocket upgrade support for Socket.IO, gzip compression, security headers, and SPA fallback
- Docker Compose stack (app + postgres + nginx) for local production-like testing
- Database backup shell script with configurable retention policy
- Production deployment guide documentation

**Files created**: `Dockerfile`, `.dockerignore`, `deploy/nginx.conf`, `deploy/docker-compose.yml`, `scripts/backup-database.sh`, `server/src/platform/storage/postgres/migrationRunner.ts`, `docs/PRODUCTION_DEPLOYMENT_GUIDE.md`  
**Files modified**: `server/src/index.ts` (import migration runner on startup), `.env.example` (production variables section), `docs/00-project-control/CURRENT_STATE.md`, `docs/00-project-control/ROADMAP_STATUS.md`, `docs/00-project-control/DECISION_LOG.md`  
**Preservation**: STORAGE_PROVIDER=inmemory continues to function without PostgreSQL. Migration runner skips entirely when not using postgres. No application behavior changes.  
**Status**: Complete.

---

## 2026-07-16 — Documentation Synchronization (Task 9)

**Decision**: Correct all stale claims in CURRENT_STATE.md, ROADMAP_STATUS.md, and DECISION_LOG.md to accurately reflect the current implementation state.  
**Reason**: Reality audit (July 15) identified 3 stale documentation claims: Analytics listed as "Hardcoded page" (actually connected since F-1), Lua Gen listed as "Not connected to AI Studio" (connected since F-2), and incorrect page/component/service counts. Documentation must be the Single Source of Truth for operators and developers.  
**Key corrections**:

- Analytics status: "Hardcoded page" → "Connected (analyticsApi, AnalyticsPage)"
- Lua Gen / AI Studio status: "Not connected to AI Studio" → "Connected (aiEngine, AiStudioPage)"
- Page count: 11 → 12 routed pages (11 page files + WorkspacePage)
- Component count: 55 → 69 .tsx component files
- Services: 16 frontend service files confirmed
- Backend routes: 28 registered endpoint groups confirmed
- All completed security hardening tasks (1-8) documented
- Removed obsolete "Next Recommended Task" section (all features complete)
- Added Feature Completion Status table
- Added Security Hardening Status table
  **Files modified**: `docs/00-project-control/CURRENT_STATE.md`, `docs/00-project-control/ROADMAP_STATUS.md`, `docs/00-project-control/DECISION_LOG.md`  
  **Verification**: Documentation-only change — no code modifications, no build impact.  
  **Status**: Complete.

---

## 2026-07-16 — Dead Code Removal (Task 8)

**Decision**: Remove all confirmed dead code from the codebase and merge studioService into studioBridgeApi.  
**Reason**: Reality audit identified 5 dead files, 1 orphan route, and 1 unused constant. `studioService.ts` called non-existent `/api/v1/studio` routes — the correct endpoint (`/api/studio`) is already served by `studioBridgeApi.ts`. Removing dead code reduces bundle size, eliminates confusion, and simplifies maintenance.  
**Files removed**: `src/pages/AiEngineDemoPage.tsx`, `src/hooks/index.ts`, `src/hooks/useSocket.ts`, `src/utils/cn.ts`, `src/types/index.ts`, `src/services/studioService.ts`  
**Files modified**: `src/services/studioBridgeApi.ts` (merged StudioSession, SyncResult, getProjectStudioStatus, syncToStudio), `src/app/router/index.tsx` (removed /ai-engine route), `src/shared/constants/index.ts` (removed navItems), `src/features/workspace/components/StudioBridgePanel.tsx`, `StudioConnectionStatus.tsx`, `SyncButton.tsx` (updated imports to studioBridgeApi)  
**Verification**: `tsc --noEmit` ✅, `vite build` ✅, `vitest run` 652/654 pass (2 pre-existing failures unrelated to dead code removal)  
**Preservation**: All existing routes render correctly. No functionality lost — AiEngineDemoPage was unrouted, hooks were unused, cn.ts was unreferenced, types were unreferenced. Studio functionality preserved via studioBridgeApi with correct base path.  
**Status**: Complete.

---

## 2026-07-16 — Socket.IO JWT Handshake Validation Implemented (Task 7)

> **Superseded by DOC-201 (July 28, 2026):** The heading and
> “cryptographic validation” wording below were inaccurate. The retained
> security change rejects arbitrary credentials, but current production
> Socket.IO authenticates a random opaque access credential by resolving its
> server-side session record.

**Decision**: Replace token-presence-only Socket.IO auth with full cryptographic validation via `AuthService.validateToken()`.  
**Reason**: The Socket.IO middleware only checked `if (!token)` — any non-empty string was accepted as a valid token in production mode. This allowed unauthenticated clients to establish persistent WebSocket connections and receive real-time events.  
**Implementation**: Updated `io.use()` middleware in `server/src/index.ts` to import the shared `authService` singleton and call `authService.validateToken(token)` for all production connections. Invalid/expired tokens are rejected with `next(new Error("Invalid or expired token"))`. Authenticated session data is attached to `socket.data.user`.  
**Affected systems**: `server/src/index.ts` (Socket.IO middleware)  
**Preservation**: Development mode bypass unchanged (all connections accepted without validation). Socket.IO event contracts unchanged. Frontend connection code unchanged (already sends tokens).  
**Status**: Complete.

---

## 2026-07-16 — JWT Cryptographic Validation Implemented (Task 6)

> **Superseded by DOC-201 (July 28, 2026):** No signed-token verification was
> introduced. The retained decision records the move from presence-only checks
> to storage-backed opaque-session lookup in `AuthService.validateToken()`.

**Decision**: Replace presence-only Bearer token check in `authMiddleware` with full cryptographic validation via `AuthService.validateToken()`.  
**Reason**: The `authMiddleware` only checked `authHeader?.startsWith("Bearer ")` — any arbitrary string passed authentication in production. This allowed unauthenticated access to all protected resources.  
**Implementation**: Created a shared `authService` singleton (`platform/auth/authServiceInstance.ts`) imported by both the security middleware and platform router. The middleware now extracts the token, validates it cryptographically, attaches the session to the request, and returns 401 for invalid/expired tokens. Cookie-based auth also validates tokens.  
**Affected systems**: `server/src/common/middleware/security.ts`, `server/src/platform/auth/authServiceInstance.ts`, `server/src/routes/platform.ts`  
**Preservation**: Development mode bypass unchanged. API key auth unchanged. Public routes unchanged. Valid tokens continue to grant access.  
**Status**: Complete.

---

## 2026-07-16 — httpOnly Cookie Token Delivery (Task 5)

> **Superseded by DOC-201 (July 28, 2026):** The current production policy is
> `Secure`, `HttpOnly`, `SameSite=Lax`, host-only. The access cookie path is `/`
> and the refresh cookie path is `/api/platform/auth/refresh`; browser auth
> response bodies are credential-free after SEC-201.

**Decision**: Move auth tokens from localStorage to httpOnly, Secure, SameSite=Strict cookies.  
**Reason**: Storing tokens in localStorage exposes them to any XSS attack vector on the page. httpOnly cookies are inaccessible to JavaScript, eliminating this attack surface entirely.  
**Implementation**: Server sets tokens as httpOnly cookies on login/register. Frontend removed all `localStorage.setItem()` calls for tokens. `authMiddleware` reads tokens from cookies in addition to Authorization header. Frontend uses `credentials: 'include'` on all fetch calls.  
**Affected systems**: `server/src/common/middleware/security.ts`, `src/services/authApi.ts`, `src/app/providers/AuthContext.tsx`  
**Preservation**: Auth flow continues to work. Frontend API calls unchanged. Session restoration via cookie-authenticated `/api/platform/auth/me` call.  
**Status**: Complete.

---

## 2026-07-16 — bcrypt Password Hashing (Task 4)

**Decision**: Replace SHA-256 password hashing with bcrypt (cost factor 12).  
**Reason**: SHA-256 is unsalted, fast, and trivially reversible via rainbow tables. bcrypt provides per-hash salts and configurable cost factor making brute-force attacks computationally expensive.  
**Implementation**: Installed `bcryptjs`. Replaced `createHash("sha256")` in `AuthService.hash()` with `bcrypt.hash(password, 12)`. Updated `login()` to use `bcrypt.compare()`. Added transparent upgrade path for existing SHA-256 hashes.  
**Affected systems**: `server/src/platform/auth/AuthService.ts`  
**Preservation**: Valid credentials continue to authenticate. Development mode unchanged.  
**Status**: Complete.

---

## 2026-07-16 — Auth Route PUBLIC_PREFIXES Fix (Task 3)

**Decision**: Add `/api/platform/auth` to the `PUBLIC_PREFIXES` array in `security.ts`.  
**Reason**: Login, register, and refresh routes were blocked by authMiddleware in production mode because only `/api/platform/users` was whitelisted. Users could not authenticate at all in production.  
**Implementation**: Added `"/api/platform/auth"` to `PUBLIC_PREFIXES` array. One-line fix.  
**Affected systems**: `server/src/common/middleware/security.ts`  
**Preservation**: Development mode bypass unchanged. All other route protection unchanged.  
**Status**: Complete.

---

## 2026-07-15 — Final v1.0 Reality Audit Results

**Decision**: Fix auth middleware PUBLIC_PREFIXES immediately (5min production blocker). Defer dead code cleanup to post-release.  
**Reason**: Reality audit found `/api/platform/auth/login` and `/api/platform/auth/register` are NOT whitelisted in `authMiddleware`. In production mode, nobody can authenticate. This is a 1-line fix that must happen before any deployment.  
**Key findings**: 14 total discrepancies — 1 critical bug, 4 dead code items, 3 stale doc claims, 3 duplicate implementations, 3 undocumented systems.  
**Affected systems**: security.ts (blocker), studioService.ts (broken), AiEngineDemoPage (dead), docs (stale).  
**Status**: Audit complete. All fixes now implemented (Tasks 3-9).

---

## 2026-07-15 — Security Release Audit Decision

**Decision**: Execute Phase 1 security hardening (H-1 through H-4, ~4.5h) before any public deployment. Safe for controlled beta/demo in current state.  
**Reason**: Authentication works functionally but uses cryptographic shortcuts (SHA-256 passwords, token presence-only validation, localStorage storage). These are acceptable for development/demo but create exploitable vectors on public internet.  
**Key findings**: 5 critical items, 5 medium items, 4 acceptable-for-now items. Total hardening budget: ~12h across 3 phases.  
**Affected systems**: AuthService, security middleware, authApi (frontend), Socket.IO auth.  
**Status**: Audit complete. All critical security hardening implemented.

---

## 2026-07-15 — Documentation Architecture System

**Decision**: Introduce docs/00-project-control/ as the Single Source of Truth for project state.  
**Reason**: Project reached size where audit documents were being overwritten, losing history. AI agents lose long-term context without a persistent knowledge system.  
**Affected systems**: Documentation structure, AI agent workflow.  
**Status**: Implemented

---

## 2026-07-15 — Product Roadmap Phase 1 Priority

**Decision**: Start UX-4 with F-1 (Analytics Real Data) as first feature.  
**Reason**: Lowest risk (pure data display), backend /api/analytics already exists, establishes pattern for connecting other demo pages.  
**Affected systems**: AnalyticsPage, new analyticsApi service.  
**Status**: ✅ Complete

---

## 2026-07-15 — Responsive Layout as Bugfix (UX-4.1)

**Decision**: Treat responsive layout issues as a bugfix, not a new feature.  
**Reason**: Layout should already work responsively per Design System spec. It's a defect in the existing implementation.  
**Affected systems**: AppShell, Sidebar, TopBar, Workspace layout, all pages.  
**Status**: ✅ Resolved (already implemented)

---

## 2026-07-15 — UX-3D Migration Closure

**Decision**: Close UX-3D migration with 2 remaining debt items (test coverage, JSDoc).  
**Reason**: Both items can be addressed incrementally alongside feature development. Blocking on 80% test coverage would delay product development indefinitely.  
**Affected systems**: All (governance rule change).  
**Status**: Implemented

---

## 2026-07-15 — Path Alias Strategy (@/)

**Decision**: Use single @/ alias mapping to src/ for all cross-directory imports. Intra-feature imports remain relative.  
**Reason**: Simplest config (one alias), works with both TypeScript and Vite, covers all subdirectories. Relative imports within a feature are acceptable and more readable for local references.  
**Affected systems**: tsconfig.json, vite.config.ts, all source files.  
**Status**: Implemented

---

## 2026-07-15 — Design Token Enforcement

**Decision**: Replace all raw Tailwind status colors (green-_, red-_, yellow-_) with semantic tokens (success-_, error-_, warning-_).  
**Reason**: Design System requires semantic meaning. Raw colors don't communicate intent. Tokens are already defined in tailwind.config.js.  
**Affected systems**: 18 source files (shared/ui, pages, workspace components).  
**Status**: Implemented

---

## 2026-07-15 — AppShell as Single Layout Wrapper

**Decision**: Use AppShell as the only layout component. Remove AppLayout and all legacy alternatives.  
**Reason**: Eliminate duplicate layouts. Single source of truth for app chrome (sidebar, topbar, statusbar).  
**Affected systems**: Frontend routing, all pages, Sidebar, TopBar.  
**Status**: Implemented (Sprint 1)

---

## 2026-07-13 — shared/ui as Canonical Component Library

**Decision**: All reusable UI components must live in src/shared/ui/. Legacy src/components/ui/ deleted.  
**Reason**: Single component library, consistent design system, no duplication.  
**Affected systems**: All pages and features importing UI components.  
**Status**: Implemented (Sprint 2)

---

## 2026-07-13 — InMemory Storage (Development Default with PostgreSQL Available)

**Decision**: Keep InMemoryBlueprintRepository as fallback storage. PostgreSQL available as primary when configured.  
**Reason**: Development phase — allows running without external database. PostgreSQL implemented as F-11 for production use.  
**Affected systems**: Backend data layer, storage provider selection.  
**Status**: ✅ Complete (F-11 implemented PostgreSQL with InMemory fallback)

---

## 2026-12-02 — Ollama as the Only Permitted LLM Provider (AD-02)

**Decision**: Ollama is the only LLM provider. `LLMProviderFactory` never selects or constructs a cloud provider (OpenAI, Anthropic, Gemini, OpenRouter, Groq), and cloud API keys do not affect selection. An explicit `DEFAULT_PROVIDER` naming a cloud provider is refused as unsatisfied. Production or `REQUIRE_LLM_PROVIDER=true` refuses to start when cloud credentials or a cloud `DEFAULT_PROVIDER` are present; other environments ignore them with a warning. The release and backend compose files no longer forward cloud credentials. The chat route returns 503 with an explicit error when no provider is configured, instead of a canned reply.  
**Reason**: Owner decision (AD-02, `requirements/DECISION_REGISTER.md`). Customer content must never reach a cloud LLM provider, and a cloud key in the environment must not change behaviour silently.  
**Conservative choices** (owner did not decide these; see `audit-phase1/R2_OLLAMA_ONLY_REMEDIATION_PROPOSAL.md` §4): the stub stays as a no-LLM state, not a provider; the cloud provider source files are left in the tree, unreferenced by the factory, and are not deleted; startup refusal applies in production and with `REQUIRE_LLM_PROVIDER=true`.  
**Affected systems**: Backend provider factory, startup (`server/src/index.ts`), chat route, deploy compose files, `.env.example`.  
**Status**: Implemented in the working tree, not committed. Verified by backend unit tests only. No Ollama runtime run has been performed.

---

## 2026-12-02 — RELEASE-BASELINE-2: Pin the Release Pair to Backend `27c66fd` and Frontend `0edb384`

**Decision**: The release pair is backend `27c66fdb2f128db86090d8c677e62132a203cc8d` (local commit on top of `ca974b5`, branch `release/cutover-1e-candidate`) and Frontend `0edb384eeb225f578f679a4759427a85c801124c` (local commit on top of `85f5370`, branch `main`). `config/cutover/release-baseline.inventory.json` pins these values. The RELEASE-BASELINE-1 pair (`ca974b5` / `85f5370`) is kept in `runtimePair.previousRuntimePairs`.  
**Reason**: Owner approval on 2026-12-02 of the local release commits and of the pin update. The commits carry the release changes that the earlier pins did not contain.  
**Affected systems**: Release baseline inventory (backend), paired-release manifest and status document (Frontend), handover documents in both repositories.  
**Status**: Local commits only. Nothing is pushed, merged or deployed. The pin update is in the working tree and is not committed, because the owner has not approved that commit. `verify-paired-repositories.mjs` cannot pass until the pinned SHAs and the committed HEADs agree, so this pair is not verified by that gate. The readiness topology group is NOT RUN, because `origin/feature/plugin-merge` and `origin/standing-pentaceratops` are absent from this clone.  
**Circularity**: Writing the pin into a tracked file creates a new commit with a different SHA. Options are recorded in the Frontend `AGENTSROOM_HANDOVER.md` section 6.

---

## 2026-12-02 — RELEASE-BASELINE-3: Pin Commits and Ancestor Rule for the Release Pair

**Decision**: The release pair stays backend `27c66fdb2f128db86090d8c677e62132a203cc8d` and Frontend `0edb384eeb225f578f679a4759427a85c801124c`, both product commits. The pin update is recorded in a separate administrative commit in each repository, on top of the product commit. `scripts/integration/verify-paired-repositories.mjs` in the Frontend repository now checks that the pinned commit exists, that it is an ancestor of HEAD, that both trees are clean, and that the Backend inventory pins the same pair. It no longer requires HEAD to equal the pin SHA.  
**Reason**: Owner approval on 2026-12-02 of the pin commits and of the gate rule change. Recording a pin in a tracked file creates a new commit with a new SHA, so strict equality of pin and HEAD could never hold after the pin itself was committed.  
**Affected systems**: Frontend `scripts/integration/verify-paired-repositories.mjs`, new `tests/pairedReleaseGate.test.mjs` (9 cases using temporary repositories), Frontend `config/integration/paired-release.json`, Backend `config/cutover/release-baseline.inventory.json`, handover documents in both repositories.  
**Status**: Local commits only. Nothing is pushed, merged or deployed. The readiness topology group remains NOT RUN, because `origin/feature/plugin-merge` and `origin/standing-pentaceratops` are absent from this clone. Live Ollama E2E remains NOT RUN.  
**Supersedes for the gate only**: the RELEASE-BASELINE-2 status text that said the strict equality gate could not pass. The pin values in RELEASE-BASELINE-2 are unchanged.

---

## 2026-12-02 — RELEASE-BASELINE-4: Frontend Control Branch Points at the Verified Pair

**Decision**: Frontend `pair/release-control` is fast-forwarded from `85f5370` to `0e1102e`, the Frontend `main` head that carries the release pin `0edb384` and the matching manifest. `frontendRelease.commit` in `config/cutover/release-baseline.inventory.json` moves to `0e1102e99913d80e7a48d1fa493649f844e235db`, so it equals the resolved control head that `release-pair-freshness.yml` checks.  
**Reason**: Owner decision on 2026-12-02 on the failing check `Exact Runtime Pair Authority` in PR #319. The workflow reads the Frontend control branch. It required the control head to name the pinned runtime `0edb384`.  
**Affected systems**: Frontend `pair/release-control` (ref move, no new commit), backend `config/cutover/release-baseline.inventory.json`, CI workflow `release-pair-freshness.yml` (unchanged).  
**Status**: Pushed. Not merged. The earlier entries RELEASE-BASELINE-1 to 3 are unchanged.

---

## 2026-12-14 — Claude Code CLI as a Local Development Generation Engine (AD-02 amendment)

**Decision**: Claude Code CLI may serve as the game-generation engine of RobloxAIStudio, for the local development environment only. It runs through a separate integration layer (`server/src/integrations/claude-code/`), not as an `LLMProviderFactory` provider. Ollama remains the provider for the existing architecture and is no longer a precondition for generation through Claude Code. The engine is off unless `CLAUDE_CODE_ENABLED=true`.
**Reason**: Owner approval on 2026-12-14 to use Claude Code as a temporary generation engine. Scope limits set by the owner: one local Windows user, one logged-in Claude Code account, a separate working directory for each project, restricted file access, no public process execution, no production deployment, and no assumption of multi-tenant readiness. The layer must allow a later move to a safer production design.
**Conservative choices** (not decided by the owner; see the integration layer): the CLI runs with `--strict-mcp-config`, `--setting-sources user`, and `--tools Read,Write,Edit,Glob,Grep` (no shell tools); permission mode `acceptEdits`; cloud API key variables are removed from the child environment so they cannot replace the subscription login; `--bare` is not used because it disables the subscription login; the model is an explicit alias (`sonnet`), because `auto` is not accepted by the CLI. Task state is in memory and the raw logs are on disk; tasks do not survive a backend restart.
**Affected systems**: Backend integration layer (new, `server/src/integrations/claude-code/`), backend configuration variables `CLAUDE_CODE_ENABLED`, `CLAUDE_CODE_BIN`, `CLAUDE_CODE_MODEL`, `CLAUDE_CODE_PROJECTS_ROOT`, `CLAUDE_CODE_TIMEOUT_MS`. The public routes, Frontend, and Workspace are not changed in this phase.
**Status**: Phase 1 (integration layer) implemented in the working tree, not committed. Verified by 17 mocked tests and by two real CLI runs (detection and one generation smoke test) on the local machine. Not connected to Create Game, Define, Build, Workspace, or Playtest (Phase 2). Not verified in Roblox Studio.
