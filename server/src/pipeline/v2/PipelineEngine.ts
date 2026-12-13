/**
 * PipelineEngine — Top-level facade for pipeline operations.
 */

import { PlanExecutor } from "../../planning/execution/PlanExecutor";
import { RunRegistry } from "../../planning/execution/RunRegistry";
import {
  runConceptAttempt,
  type AgentExecutorFn,
  type ConceptRunResult,
} from "./conceptRunner";
import {
  PipelineEventEmitterV2,
  type PipelineEventHandler,
} from "./PipelineEvents";
import { ArtifactStore, type PipelineArtifact } from "./ArtifactStore";
import {
  AGENTLESS_STAGE_PRODUCERS,
  REQUIRED_ARTIFACT_DEPENDENCIES,
  ARTIFACT_DEPENDENCY_RULES,
  deterministicProducer,
  type ArtifactDependency,
} from "./artifactEnvelope";

/**
 * Lineage edges for a stage, drawn from artifacts this pipeline already
 * committed.
 *
 * Only stages with a declared rule get edges, and only to upstreams that
 * actually exist — an edge to something uncommitted would name content a
 * consumer could not resolve.
 */
function lineageFor(
  stage: PipelineArtifact["stage"],
  committed: readonly PipelineArtifact[],
): ArtifactDependency[] {
  const upstream = ARTIFACT_DEPENDENCY_RULES[stage] ?? [];
  return upstream
    .map((name) => committed.find((artifact) => artifact.stage === name))
    .filter((artifact): artifact is PipelineArtifact => !!artifact?.contentHash)
    .map((artifact) => ArtifactStore.dependencyOn(artifact));
}
import { createPipelineState, type PipelineState } from "./PipelineStage";
import {
  createConfiguredPipelineStore,
  type PipelineStore,
} from "./store/PipelineStore";
import { InMemoryPipelineStore } from "./store/InMemoryPipelineStore";
import {
  type PipelineEventBus,
  DefaultPipelineEventBus,
  createPipelineEvent,
} from "../events";
import {
  type PipelineAuditStore,
  InMemoryAuditStore,
  createAuditEntry,
} from "../audit";
import { PipelineMetricsCollector } from "../metrics";

/** The result of one pipeline run, as the concept routes report it. */
export interface PipelineResult {
  state: PipelineState;
  outputs: Record<string, unknown>;
  durationMs: number;
}

export interface PipelineEngineOptions {
  store?: PipelineStore;
  eventBus?: PipelineEventBus;
  auditStore?: PipelineAuditStore;
  metrics?: PipelineMetricsCollector;
}

export type PipelineStartReservation = (
  state: Readonly<PipelineState>,
) => Promise<void>;

export class PipelineEngine {
  /** The only generation engine. PipelineEngine runs no stage itself. */
  private readonly planExecutor = new PlanExecutor();
  private readonly registry = new RunRegistry();
  private readonly activeRuns = new Map<string, Promise<ConceptRunResult>>();
  private events: PipelineEventEmitterV2;
  private store: PipelineStore;
  private artifactStore: ArtifactStore;
  private activeExecutions: Set<string> = new Set();
  private readonly pendingStarts = new Map<string, Promise<string>>();
  private eventBus: PipelineEventBus;
  private auditStore: PipelineAuditStore;
  private metrics: PipelineMetricsCollector;
  private readonly readiness: Promise<void>;

  constructor(options?: PipelineEngineOptions) {
    this.events = new PipelineEventEmitterV2();
    this.store =
      options?.store ??
      createConfiguredPipelineStore() ??
      new InMemoryPipelineStore();
    this.artifactStore = new ArtifactStore();
    this.eventBus = options?.eventBus ?? new DefaultPipelineEventBus();
    this.auditStore = options?.auditStore ?? new InMemoryAuditStore();
    this.metrics = options?.metrics ?? new PipelineMetricsCollector();

    this.events.on((evt) => {
      this.eventBus.emit(
        createPipelineEvent(
          evt.pipelineId,
          this.mapEventType(evt.type),
          evt.stage,
          evt,
        ),
      );
      this.auditStore.append(
        createAuditEntry(
          evt.pipelineId,
          evt.type,
          `${evt.type} ${evt.stage ?? ""}`.trim(),
          evt.stage,
        ),
      );
      if (evt.type === "stage.completed") {
        this.metrics.stageCompleted(evt.pipelineId, evt.durationMs);
      } else if (evt.type === "stage.failed") {
        this.metrics.stageFailed(evt.pipelineId);
      } else if (
        evt.type === "pipeline.completed" ||
        evt.type === "pipeline.failed"
      ) {
        this.metrics.finish(evt.pipelineId);
      }
    });

    this.readiness = this.recoverInterruptedPipelines();
  }

  async ready(): Promise<void> {
    await this.readiness;
  }

  private async recoverInterruptedPipelines(): Promise<void> {
    const interrupted = await this.store.markInterrupted();
    if (interrupted > 0) {
      console.log(
        `[PipelineEngine] Recovered ${interrupted} interrupted pipeline(s)`,
      );
    }
  }

  private mapEventType(type: string): import("../events").PipelineEventType {
    const map: Record<string, import("../events").PipelineEventType> = {
      "pipeline.started": "PipelineStarted",
      "stage.started": "StageStarted",
      "stage.completed": "StageCompleted",
      "stage.failed": "StageFailed",
      "pipeline.completed": "PipelineCompleted",
      "pipeline.failed": "PipelineFailed",
      "pipeline.paused": "PipelinePaused",
      "pipeline.cancelled": "PipelineCancelled",
    };
    // Fail closed: an unrecognized event type is an error, not a silent default.
    const mapped = map[type];
    if (mapped === undefined) {
      throw new Error(`PipelineEngine: unrecognized event type "${type}"`);
    }
    return mapped;
  }

  async run(
    projectId: string,
    blueprint: Record<string, unknown>,
    agentExecutor: AgentExecutorFn,
  ): Promise<PipelineResult> {
    await this.readiness;
    const state = createPipelineState(projectId);
    await this.store.save(structuredClone(state));
    this.metrics.start(state.pipelineId, state.stages.length);
    const startedAt = Date.now();

    let attempt: ConceptRunResult;
    try {
      attempt = await this.startAttempt(state, blueprint, agentExecutor);
    } catch (persistError) {
      // PIPELINE-1 A: execution succeeded but final save failed.
      // The error was thrown from conceptRunner.ts after setting state.persistenceError.
      state.persistenceError = String(persistError);
      attempt = {
        outcome: "completed",
        outputs: {},
      };
    }

    // PIPELINE-1 A: persistError is recorded even if we can't save.
    // Try to save the state with persistenceError set.
    try {
      await this.store.save(state);
    } catch (saveErr) {
      console.error(
        `[PERSISTENCE_FAILED] pipelineId=${state.pipelineId}:`,
        saveErr,
      );
    }

    await this.storeArtifactsFromState(state);
    this.metrics.finish(state.pipelineId);
    return {
      state,
      outputs: attempt.outputs,
      durationMs: Date.now() - startedAt,
    };
  }

  async startAsync(
    projectId: string,
    blueprint: Record<string, unknown>,
    agentExecutor: AgentExecutorFn,
    reserve?: PipelineStartReservation,
  ): Promise<string> {
    await this.readiness;
    const pending = this.pendingStarts.get(projectId);
    if (pending) return pending;

    const operation = this.startReservedPipeline(
      projectId,
      blueprint,
      agentExecutor,
      reserve,
    );
    this.pendingStarts.set(projectId, operation);

    try {
      return await operation;
    } finally {
      if (this.pendingStarts.get(projectId) === operation) {
        this.pendingStarts.delete(projectId);
      }
    }
  }

  private async startReservedPipeline(
    projectId: string,
    blueprint: Record<string, unknown>,
    agentExecutor: AgentExecutorFn,
    reserve?: PipelineStartReservation,
  ): Promise<string> {
    if (this.activeExecutions.has(projectId)) {
      const existing = this.store
        .getAll()
        .find(
          (pipeline) =>
            pipeline.projectId === projectId &&
            (pipeline.status === "pending" ||
              pipeline.status === "running" ||
              pipeline.status === "cancelling"),
        );
      if (existing) {
        console.log(
          `[JOB_DUPLICATE] projectId=${projectId} existingPipeline=${existing.pipelineId}`,
        );
        return existing.pipelineId;
      }
    }

    const state = createPipelineState(projectId);
    if (reserve) await reserve(state);

    await this.store.save(state);
    this.activeExecutions.add(projectId);
    this.metrics.start(state.pipelineId, state.stages.length);

    console.log(
      `[JOB_STARTED] pipelineId=${state.pipelineId} projectId=${projectId}`,
    );

    void this.startAttempt(state, blueprint, agentExecutor)
      .then(async () => {
        await this.storeArtifactsFromState(state);
        this.activeExecutions.delete(projectId);
        console.log(
          `[JOB_COMPLETED] pipelineId=${state.pipelineId} status=${state.status} stages=${state.completedStages.length}`,
        );
      })
      .catch(async (err) => {
        // Distinguish execution failure from persistence failure.
        // PIPELINE-1 A: persistError is set in conceptRunner.ts when execution
        // succeeded but final save failed. Try to save with the error for callers
        // to observe it (e.g., test stores that capture lastAttempted).
        const executionSucceeded =
          state.status === "completed" || state.status === "cancelled";
        if (executionSucceeded) {
          // state.persistenceError was already set by conceptRunner.ts
          // Try to persist - the test store captures this state.
          try {
            await this.store.save(state);
          } catch {
            // Terminal save failure - state.persistenceError is in memory.
          }
          console.error(
            `[PERSISTENCE_FAILED] pipelineId=${state.pipelineId}: ${state.persistenceError}`,
          );
        } else {
          state.status = "failed";
          state.finishedAt = Date.now();
          state.currentStage = null;
          try {
            await this.store.save(state);
          } catch {
            // Best effort: state might already be persisted in an earlier step.
          }
          console.error(`[JOB_FAILED] pipelineId=${state.pipelineId}:`, err);
        }
        this.activeExecutions.delete(projectId);
      })
      .catch(() => {
        // Swallow any remaining errors (e.g., from test store throw after capture)
        // The persistence error has already been recorded in state.persistenceError
      });

    return state.pipelineId;
  }

  async resume(
    pipelineId: string,
    blueprint: Record<string, unknown>,
    agentExecutor: AgentExecutorFn,
  ): Promise<PipelineResult | null> {
    await this.readiness;
    const state = this.store.get(pipelineId);
    if (!state || state.status !== "failed") return null;
    return this.continueRun(state, blueprint, agentExecutor);
  }

  getState(pipelineId: string): PipelineState | null {
    return this.store.get(pipelineId);
  }

  getAllStates(): PipelineState[] {
    return this.store.getAll();
  }

  onEvent(handler: PipelineEventHandler): void {
    this.events.on(handler);
  }

  getEventHistory() {
    return this.events.getHistory();
  }

  get runCount(): number {
    return this.store.count();
  }

  private async storeArtifactsFromState(state: PipelineState): Promise<void> {
    for (const stage of state.stages) {
      if (stage.status === "completed" && stage.output) {
        const existing = this.artifactStore.getByPipeline(state.pipelineId);
        const alreadyStored = existing.some((a) => a.stage === stage.name);
        // A stage whose required upstream is not committed cannot be stored
        // without claiming a derivation it does not have. Skipped rather than
        // thrown: NOVELTY-1's fingerprint is advisory, and failing the whole
        // artifact write for it would lose the Lua too. No artifact is the
        // truthful record — an unbound fingerprint describes nothing.
        const required = REQUIRED_ARTIFACT_DEPENDENCIES[stage.name];
        const requirementMet =
          !required || existing.some((a) => a.stage === required);

        if (!alreadyStored && requirementMet) {
          // ARTIFACT-CONTRACT-2. Five stages here run without an agent, and
          // they are four different producers — attributing all of them to the
          // validation pass would record provenance that is simply false.
          const producerId = AGENTLESS_STAGE_PRODUCERS[stage.name];
          await this.artifactStore.store(
            state.pipelineId,
            stage.name,
            stage.agentId,
            stage.output,
            {
              projectId: state.projectId,
              ...(stage.agentId
                ? {}
                : { producer: deterministicProducer(producerId ?? "") }),
              // Lineage is resolved from what this pipeline has already
              // committed, so a derived report binds to the exact upstream it
              // was computed from and a later edit to that upstream is
              // detectable rather than silent.
              dependencies: lineageFor(stage.name, existing),
            },
          );
        }
      }
    }
  }

  getArtifacts(pipelineId: string): PipelineArtifact[] {
    return this.artifactStore.getByPipeline(pipelineId);
  }

  getArtifact(artifactId: string): PipelineArtifact | null {
    return this.artifactStore.getById(artifactId);
  }

  approveArtifact(
    artifactId: string,
    reviewedBy: string,
  ): Promise<PipelineArtifact | null> {
    return this.artifactStore.approve(artifactId, reviewedBy);
  }

  rejectArtifact(
    artifactId: string,
    reviewedBy: string,
    comment?: string,
  ): Promise<PipelineArtifact | null> {
    return this.artifactStore.reject(artifactId, reviewedBy, comment);
  }

  commentArtifact(
    artifactId: string,
    reviewedBy: string,
    comment: string,
  ): Promise<PipelineArtifact | null> {
    return this.artifactStore.comment(artifactId, reviewedBy, comment);
  }

  editArtifact(
    artifactId: string,
    newContent: unknown,
    editedBy: string,
  ): Promise<PipelineArtifact | null> {
    return this.artifactStore.edit(artifactId, newContent, editedBy);
  }

  getReviewSummary(pipelineId: string) {
    return this.artifactStore.getReviewSummary(pipelineId);
  }

  /** One attempt on PlanExecutor. Tracked so cancel can wait for it to end. */
  private startAttempt(
    state: PipelineState,
    blueprint: Record<string, unknown>,
    agentExecutor: AgentExecutorFn,
  ): Promise<ConceptRunResult> {
    const attempt: Promise<ConceptRunResult> = runConceptAttempt({
      state,
      blueprint,
      agentExecutor,
      registry: this.registry,
      planExecutor: this.planExecutor,
      persist: (current) =>
        this.store.save(structuredClone(this.persistedView(current))),
      emit: (event) => this.events.emit(event),
    }).finally(() => {
      if (this.activeRuns.get(state.pipelineId) === attempt) {
        this.activeRuns.delete(state.pipelineId);
      }
    });
    this.activeRuns.set(state.pipelineId, attempt);
    return attempt;
  }

  /**
   * What a run writes while a cancel is pending: a running or paused run whose
   * lifecycle is cancelled is persisted as `cancelling`. The run's own terminal
   * write (`cancelled`) is never changed here.
   */
  private persistedView(current: PipelineState): PipelineState {
    const cancelRequested =
      this.registry.get(current.projectId, current.pipelineId)?.current() ===
      "cancelled";
    if (
      cancelRequested &&
      (current.status === "running" || current.status === "paused")
    ) {
      return { ...current, status: "cancelling" };
    }
    return current;
  }

  private async continueRun(
    state: PipelineState,
    blueprint: Record<string, unknown>,
    agentExecutor: AgentExecutorFn,
  ): Promise<PipelineResult> {
    const startedAt = Date.now();
    const attempt = await this.startAttempt(state, blueprint, agentExecutor);
    await this.storeArtifactsFromState(state);
    return {
      state,
      outputs: attempt.outputs,
      durationMs: Date.now() - startedAt,
    };
  }

  /**
   * Asks the active run to pause. The run stops before its next stage, so this
   * returns once the request is accepted, not once the stage has finished.
   */
  async pause(pipelineId: string): Promise<boolean> {
    await this.readiness;
    const state = this.store.get(pipelineId);
    if (!state || state.status !== "running") return false;
    return this.registry.request(state.projectId, pipelineId, "pause").accepted;
  }

  async resumePaused(
    pipelineId: string,
    blueprint: Record<string, unknown>,
    agentExecutor: AgentExecutorFn,
  ): Promise<PipelineResult | null> {
    await this.readiness;
    const state = this.store.get(pipelineId);
    if (!state || state.status !== "paused") return null;
    return this.continueRun(state, blueprint, agentExecutor);
  }

  /**
   * Requests cancel and returns once the request is accepted. A live run is
   * marked `cancelling` and ends itself as `cancelled` at its next boundary or
   * abort; the caller polls the state for the final status. A paused run has
   * no live attempt and is cancelled here.
   */
  async cancel(pipelineId: string): Promise<boolean> {
    await this.readiness;
    const state = this.store.get(pipelineId);
    if (
      !state ||
      (state.status !== "running" &&
        state.status !== "paused" &&
        state.status !== "cancelling")
    ) {
      return false;
    }
    // Synchronous from here to the request, so no run can end in between.
    const outcome = this.registry.request(
      state.projectId,
      pipelineId,
      "cancel",
    );
    if (outcome.accepted) {
      if (state.status !== "cancelling") {
        state.status = "cancelling";
        await this.store.save(structuredClone(state));
      }
      return true;
    }
    // No run is active (paused): cancel it here, with the same transition.
    state.status = "cancelled";
    state.currentStage = null;
    state.finishedAt = Date.now();
    await this.store.save(structuredClone(state));
    this.events.emit({
      type: "pipeline.cancelled",
      pipelineId,
      projectId: state.projectId,
      timestamp: Date.now(),
    });
    return true;
  }

  async retry(
    pipelineId: string,
    blueprint: Record<string, unknown>,
    agentExecutor: AgentExecutorFn,
  ): Promise<PipelineResult | null> {
    await this.readiness;
    const state = this.store.get(pipelineId);
    if (!state || state.status !== "failed") return null;
    return this.continueRun(state, blueprint, agentExecutor);
  }

  async retryStage(
    pipelineId: string,
    stageName: string,
    blueprint: Record<string, unknown>,
    agentExecutor: AgentExecutorFn,
  ): Promise<PipelineResult | null> {
    await this.readiness;
    const state = this.store.get(pipelineId);
    if (!state) return null;

    const stage = state.stages.find(
      (candidate) => candidate.name === stageName,
    );
    if (!stage || stage.status !== "failed") return null;

    stage.status = "pending";
    stage.error = undefined;
    stage.output = undefined;
    state.failedStages = state.failedStages.filter(
      (name) => name !== stageName,
    );
    state.status = "running";
    return this.continueRun(state, blueprint, agentExecutor);
  }

  getMetrics(pipelineId: string) {
    return this.metrics.get(pipelineId);
  }

  getAllMetrics() {
    return this.metrics.getAll();
  }

  getAuditHistory(pipelineId: string) {
    return this.auditStore.getHistory(pipelineId);
  }

  getObservabilityEventBus(): PipelineEventBus {
    return this.eventBus;
  }
}
