/**
 * conceptRunner.ts
 *
 * Stage 3A-4E. Runs one concept pipeline attempt on PlanExecutor, the only
 * generation engine. This module is the concept pipeline's stage loop. It keeps the same state the concept API reads: stage records,
 * completedStages and failedStages, checkpoints, and the same stage and
 * pipeline events, in the same order.
 *
 * Ordering rules kept from the original executor:
 * - A transition is written to the store (awaited) before its event is emitted.
 * - A failed stage stops the run and is recorded as failed, with its reason.
 * - A stage that completed before is never run again on resume or retry.
 *
 * Lifecycle: each attempt owns one RunLifecycle in the RunRegistry. Pause,
 * cancel and abort reach a running agent through that lifecycle's AbortSignal.
 */

import { CONCEPT_STAGE_NODES } from "./conceptStageNodes";
import {
  STAGE_ORDER,
  type PipelineState,
  type StageName,
  type StageRecord,
} from "./PipelineStage";
import type { PipelineEventData } from "./PipelineEvents";
import { PlanExecutor } from "../../planning/execution/PlanExecutor";
import { RunRegistry } from "../../planning/execution/RunRegistry";
import {
  runDeterministicService,
  validationReportFrom,
} from "../../planning/execution/deterministicServices";
import { TaskGraph, type TaskNode } from "../../planning/model/TaskGraph";

export type AgentExecutorFn = (
  agentId: string,
  input: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

export type ConceptRunOutcome = "completed" | "failed" | "paused" | "cancelled";

export interface ConceptRunInput {
  readonly state: PipelineState;
  readonly blueprint: Record<string, unknown>;
  readonly agentExecutor: AgentExecutorFn;
  readonly registry: RunRegistry;
  readonly planExecutor: PlanExecutor;
  /** Awaited before each transition's event is emitted. */
  readonly persist: (state: PipelineState) => Promise<void>;
  readonly emit: (event: PipelineEventData) => void;
  readonly now?: () => number;
}

export interface ConceptRunResult {
  readonly outcome: ConceptRunOutcome;
  readonly outputs: Record<string, unknown>;
}

const nodeIdOf = (stage: StageName): string => `concept-${stage}`;

/** The chain of stages that run on PlanExecutor. REQUEST is input, not a node. */
function chainStages(): StageName[] {
  return STAGE_ORDER.filter(
    (stage) => CONCEPT_STAGE_NODES[stage].kind !== "input",
  );
}

export async function runConceptAttempt(
  input: ConceptRunInput,
): Promise<ConceptRunResult> {
  const { state, registry, planExecutor, persist, emit } = input;
  // A cancel that arrived before this attempt started is final.
  if (state.status === "cancelled") {
    return { outcome: "cancelled", outputs: outputsOf(state, input.blueprint) };
  }
  const now = input.now ?? Date.now;
  const lifecycle = registry.create(state.projectId, state.pipelineId);
  if (!lifecycle) {
    throw new Error(`pipeline ${state.pipelineId} already has an active run`);
  }

  const stageRecord = (stage: StageName): StageRecord => {
    const found = state.stages.find((s) => s.name === stage);
    if (!found) throw new Error(`pipeline state has no stage ${stage}`);
    return found;
  };
  const event = (
    type: PipelineEventData["type"],
    stage?: StageName,
    extra: Partial<PipelineEventData> = {},
  ): PipelineEventData => ({
    type,
    pipelineId: state.pipelineId,
    projectId: state.projectId,
    ...(stage ? { stage } : {}),
    timestamp: now(),
    ...extra,
  });

  // Stage transitions: persist first, then announce.
  const beginStage = async (stage: StageName): Promise<void> => {
    const rec = stageRecord(stage);
    rec.status = "running";
    rec.startedAt = now();
    state.currentStage = stage;
    await persist(state);
    emit(event("stage.started", stage));
  };
  const completeStage = async (
    stage: StageName,
    output: Record<string, unknown>,
  ): Promise<void> => {
    const rec = stageRecord(stage);
    rec.status = "completed";
    rec.completedAt = now();
    rec.durationMs = rec.completedAt - (rec.startedAt ?? rec.completedAt);
    rec.output = output;
    if (!state.completedStages.includes(stage))
      state.completedStages.push(stage);
    await persist(state);
    emit(event("stage.completed", stage, { durationMs: rec.durationMs }));
  };
  const failStage = async (stage: StageName, error: string): Promise<void> => {
    const rec = stageRecord(stage);
    rec.status = "failed";
    rec.completedAt = now();
    rec.durationMs = rec.completedAt - (rec.startedAt ?? rec.completedAt);
    rec.error = error;
    if (!state.failedStages.includes(stage)) state.failedStages.push(stage);
    await persist(state);
    emit(event("stage.failed", stage, { error }));
  };

  try {
    state.status = "running";
    state.failedStages = [];

    // A stage left "running" by an earlier attempt was interrupted; it did not
    // complete, so it runs again. Completed stages are kept as they are.
    for (const rec of state.stages) {
      if (rec.status === "running" || rec.status === "failed") {
        rec.status = "pending";
        rec.error = undefined;
      }
    }
    await persist(state);
    emit(event("pipeline.started"));

    // REQUEST: the input. Completes first, with the passthrough output the
    // v2 executor always recorded, so every later stage sees it.
    const request = stageRecord("REQUEST");
    if (request.status !== "completed") {
      await beginStage("REQUEST");
      await completeStage("REQUEST", { _stage: "REQUEST", _passthrough: true });
    }
    const requestOutput = (stageRecord("REQUEST").output ?? {}) as Record<
      string,
      unknown
    >;

    const stages = chainStages();
    const nodeInput = { ...input.blueprint, ...requestOutput };

    const graph = new TaskGraph(`concept:${state.pipelineId}`);
    stages.forEach((stage, index) => {
      const mapping = CONCEPT_STAGE_NODES[stage];
      const isService = mapping.kind === "service";
      const agent =
        mapping.kind === "agent"
          ? mapping.agent
          : (mapping as { service: string }).service;
      const node: TaskNode = {
        id: nodeIdOf(stage),
        ...(isService ? { kind: "service" as const } : {}),
        agent,
        type: stage.toLowerCase(),
        input: { ...nodeInput },
        dependencies: index === 0 ? [] : [nodeIdOf(stages[index - 1])],
        status: "pending",
        priority: index + 1,
      };
      graph.addNode(node);
    });

    const stageOfNode = (nodeId: string): StageName | undefined =>
      stages.find((stage) => nodeIdOf(stage) === nodeId);
    const stageOfAgent = (agent: string): StageName | undefined =>
      stages.find((stage) => {
        const m = CONCEPT_STAGE_NODES[stage];
        return (
          m.kind !== "input" &&
          (m.kind === "agent" ? m.agent : m.service) === agent
        );
      });

    const completedNodes = new Map<string, Record<string, unknown>>();
    for (const stage of stages) {
      const rec = stageRecord(stage);
      if (rec.status === "completed") {
        completedNodes.set(
          nodeIdOf(stage),
          (rec.output ?? {}) as Record<string, unknown>,
        );
      }
    }

    const agentStage = (agent: string): StageName => {
      const stage = stageOfAgent(agent);
      if (!stage) throw new Error(`no concept stage runs agent ${agent}`);
      return stage;
    };

    const result = await planExecutor.executePlan(
      state.pipelineId,
      graph,
      async (agent, agentInput) => {
        await beginStage(agentStage(agent));
        // A cancel can land while the stage record is being persisted. The
        // agent must not start on an aborted run: its abort listener would
        // never fire, and the run would hang.
        if (lifecycle.signal.aborted) {
          const cancelled = new Error("Cancelled before execution");
          cancelled.name = "AbortError";
          throw cancelled;
        }
        return input.agentExecutor(agent, agentInput);
      },
      {
        projectId: state.projectId,
        stopOnFailure: true,
        completedNodes,
        serviceExecutor: async (service, serviceInput) => {
          const stage = stageOfAgent(service);
          if (stage) await beginStage(stage);
          if (service === "validation") {
            const lua = stageRecord("LUA_GENERATION");
            const luaPresent =
              lua.status === "completed" && lua.output !== undefined;
            return validationReportFrom({
              accumulated: serviceInput,
              luaStageOutput: lua.output,
              luaPresent,
            });
          }
          return runDeterministicService(service, serviceInput);
        },
        boundary: () => lifecycle.boundary(),
        signal: lifecycle.signal,
        // The concept pipeline never read memory or switched agents. Keep it so.
        memory: false,
        adaptiveSelection: false,
        onNodeCompleted: async (nodeId, output) => {
          const stage = stageOfNode(nodeId);
          if (stage) await completeStage(stage, output);
        },
      },
    );

    // Reconcile every node against its stage record, so the record never
    // disagrees with what the engine reports.
    for (const stage of stages) {
      const node = graph.getNode(nodeIdOf(stage));
      const rec = stageRecord(stage);
      if (
        node?.status === "failed" &&
        rec.status !== "failed" &&
        rec.status !== "completed"
      ) {
        if (result.stopReason !== "cancelled") {
          await failStage(stage, node.error ?? "stage failed");
        }
      }
    }

    if (result.stopReason === "cancelled") {
      // An interrupted stage did not complete and did not fail on its own
      // merits. It returns to pending so a later retry runs it again.
      for (const stage of stages) {
        const rec = stageRecord(stage);
        if (rec.status === "running" || rec.status === "failed") {
          rec.status = "pending";
          rec.error = undefined;
          rec.startedAt = undefined;
          state.failedStages = state.failedStages.filter((s) => s !== stage);
        }
      }
      state.status = "cancelled";
      state.currentStage = null;
      state.finishedAt = now();
      await persist(state);
      emit(event("pipeline.cancelled"));
      return {
        outcome: "cancelled",
        outputs: outputsOf(state, input.blueprint),
      };
    }

    if (result.stopReason === "paused") {
      const interrupted = stages.find(
        (s) => stageRecord(s).status === "running",
      );
      if (interrupted) stageRecord(interrupted).status = "pending";
      state.status = "paused";
      state.currentStage = null;
      await persist(state);
      emit(event("pipeline.paused"));
      return { outcome: "paused", outputs: outputsOf(state, input.blueprint) };
    }

    const failed = stages.find((s) => stageRecord(s).status === "failed");
    if (failed || state.failedStages.length > 0) {
      const reason =
        stageRecord(failed ?? state.failedStages[0]!).error ?? "stage failed";
      state.status = "failed";
      state.currentStage = null;
      state.finishedAt = now();
      await persist(state);
      emit(event("pipeline.failed", undefined, { error: reason }));
      return { outcome: "failed", outputs: outputsOf(state, input.blueprint) };
    }

    state.status = "completed";
    state.currentStage = null;
    state.finishedAt = now();
    try {
      await persist(state);
      emit(event("pipeline.completed"));
      return {
        outcome: "completed",
        outputs: outputsOf(state, input.blueprint),
      };
    } catch (persistError) {
      // PIPELINE-1 A: execution succeeded but persistence failed.
      // Record the error in state so callers can observe it.
      // Throw the error so PipelineEngine's catch can handle it and
      // capture the state with persistenceError set.
      state.persistenceError = String(persistError);
      emit(event("pipeline.completed")); // Still emit - the work did complete.
      throw persistError; // Re-throw for PipelineEngine to catch
    }
  } finally {
    registry.release(state.projectId, state.pipelineId);
  }
}

/** Blueprint plus every completed stage's output, in stage order. */
function outputsOf(
  state: PipelineState,
  blueprint: Record<string, unknown>,
): Record<string, unknown> {
  const outputs: Record<string, unknown> = { ...blueprint };
  for (const stage of STAGE_ORDER) {
    const rec = state.stages.find((s) => s.name === stage);
    if (rec?.status === "completed" && rec.output)
      Object.assign(outputs, rec.output);
  }
  return outputs;
}
