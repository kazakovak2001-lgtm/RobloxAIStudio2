/**
 * PlanExecutor.ts
 *
 * Executes a TaskGraph by resolving dependencies and coordinating agents.
 * Integrates with Memory v0.6 (context injection) and Evaluation v0.5 (scoring).
 * Supports sequential + parallel execution where DAG permits.
 */

import { TaskGraph, type TaskNode } from "../model/TaskGraph";
import { AgentMemoryBridge } from "../../memory/agents/AgentMemoryBridge";
import { AgentEvaluator } from "../../evaluation/agents/AgentEvaluator";
import { ExecutionTracer } from "../../core/observability/ExecutionTracer";
import { AgentDecisionEngine } from "../../core/agents/AgentDecisionEngine";
import type { PipelineEventPublisher } from "../../types/pipeline-events";
import { runWithExecutionSignal } from "../../core/runtime/executionSignal";

export interface ExecutionOptions {
  projectId?: string;
  parallel?: boolean; // allow parallel execution of independent nodes
  stopOnFailure?: boolean;
  maxRetries?: number;
  /**
   * Stage 3A. Nodes that already completed in an earlier run, keyed by node id
   * with the output that run recorded. Each is marked done before execution
   * starts, so its agent is never called again and its output feeds its
   * dependents. A node id that is not in the graph is refused, not ignored.
   */
  completedNodes?: ReadonlyMap<string, Record<string, unknown>>;
  /**
   * Stage 3A-4. Consulted before each node starts. `pause` stops the run
   * with unreached nodes still `pending` (resumable). `cancel` marks them
   * skipped with the reason and stops. Absent means `run`.
   */
  boundary?: () => "run" | "pause" | "cancel";
  /**
   * Stage 3A-4B. When aborted, the run stops at the next boundary as cancel.
   * The signal does not interrupt a node that is already running: the agent
   * contract takes no signal yet, so cancel takes effect after that node.
   */
  signal?: AbortSignal;
  /**
   * Stage 3A-4E. Per-run agent policy. Defaults keep canonical generation
   * unchanged. A run that must not read memory or switch agents (the concept
   * pipeline, which never did either) sets both to false.
   */
  memory?: boolean;
  adaptiveSelection?: boolean;
  /**
   * Stage 3A-4. Awaited after each node completes, before the next node
   * starts. The caller persists the checkpoint here; a rejected write fails the
   * run rather than being ignored.
   */
  onNodeCompleted?: (
    nodeId: string,
    output: Record<string, unknown>,
  ) => Promise<void>;
  /**
   * Stage 3A. Runs nodes whose kind is `service`. Such a node names a
   * deterministic service, not an agent. A service node with no executor here
   * fails closed rather than running without one.
   */
  serviceExecutor?: ServiceExecutorFn;
}

export type ServiceExecutorFn = (
  serviceId: string,
  input: Record<string, unknown>,
) => Promise<Record<string, unknown>> | Record<string, unknown>;

/**
 * SEC-PLAN-RETRY-CEILING-001. `maxRetries` reaches here straight from the
 * request body of POST /api/v1/plan/execute and POST /api/plan/execute, and
 * every attempt calls an agent — and so a provider — again. A caller may
 * narrow the attempts, never widen them past this server-owned ceiling, which
 * matches the highest `maxAttempts` any agent declares in AGENT-CONTRACT-1.
 */
export const PLAN_NODE_MAX_ATTEMPTS = 3;

export function boundPlanNodeAttempts(requested: unknown): number {
  if (typeof requested !== "number" || !Number.isFinite(requested)) return 1;
  return Math.min(Math.max(Math.floor(requested), 1), PLAN_NODE_MAX_ATTEMPTS);
}

export interface PlanExecutionResult {
  planId: string;
  graph: TaskGraph;
  success: boolean;
  completedNodes: number;
  failedNodes: number;
  /** Nodes that never ran because a dependency did not complete. */
  skippedNodes: number;
  totalDurationMs: number;
  outputs: Record<string, unknown>;
  /**
   * Stage 3A-4. Why the run stopped before every node finished, when a
   * boundary decision stopped it. Absent for a run that ran to its end.
   * A paused run leaves its unreached nodes `pending`, so a later call with
   * `completedNodes` continues it without re-running finished work.
   */
  stopReason?: "paused" | "cancelled";
}

/**
 * Mark every node that can no longer run, naming what it was waiting for.
 *
 * A dependency is unsatisfiable when its node failed, or when the graph has
 * no such node at all. The second case used to strand the executor silently:
 * `getReadyNodes()` requires each dependency to exist, so a node pointing at
 * a task that was never planned could never become ready.
 */
function recordBlockedNodes(graph: TaskGraph, unblockedReason: string): void {
  // Resolve every reason against the graph as it stands now, before marking
  // anything. Marking as we go would make an earlier node's fresh `skipped`
  // status count as satisfied for the node after it, and that node would then
  // be told it was blocked by nothing.
  const reasons = graph
    .getAllNodes()
    .filter((node) => node.status === "pending")
    .map((node) => {
      const blockers = node.dependencies.filter((depId) => {
        const dep = graph.getNode(depId);
        return !dep || (dep.status !== "done" && dep.status !== "skipped");
      });
      return {
        id: node.id,
        reason:
          blockers.length > 0
            ? `Blocked by unsatisfied dependencies: ${blockers.join(", ")}`
            : unblockedReason,
      };
    });

  for (const { id, reason } of reasons) {
    graph.markSkipped(id, reason);
  }
}

export class PlanExecutor {
  private memoryBridge: AgentMemoryBridge;
  private evaluator: AgentEvaluator;
  private tracer: ExecutionTracer;
  private decisionEngine: AgentDecisionEngine;
  private events?: PipelineEventPublisher;

  constructor(
    memoryBridge?: AgentMemoryBridge,
    evaluator?: AgentEvaluator,
    tracer?: ExecutionTracer,
    decisionEngine?: AgentDecisionEngine,
    events?: PipelineEventPublisher,
  ) {
    this.memoryBridge = memoryBridge ?? new AgentMemoryBridge();
    this.evaluator = evaluator ?? new AgentEvaluator();
    this.tracer = tracer ?? ExecutionTracer.instance();
    this.decisionEngine = decisionEngine ?? new AgentDecisionEngine();
    this.events = events;
  }

  /**
   * Execute a full plan by iterating through the DAG.
   */
  async executePlan(
    planId: string,
    graph: TaskGraph,
    agentExecutor: (
      agentType: string,
      input: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>,
    options: ExecutionOptions = {},
  ): Promise<PlanExecutionResult> {
    const totalStart = Date.now();
    const { projectId, stopOnFailure = true } = options;
    const maxRetries = boundPlanNodeAttempts(options.maxRetries ?? 1);

    console.log(
      `[PLAN-EXEC] Starting | Plan: ${planId} | Tasks: ${graph.size} | Goal: ${graph.goal.slice(0, 60)}`,
    );

    // Emit trace: plan started
    this.tracer.startExecution(
      planId,
      planId,
      graph.goal,
      graph.size,
      projectId,
    );
    await this.emitPipelineStarted(planId, projectId);

    // Reset adaptive agent switch counts for this execution
    this.decisionEngine.resetSwitchCounts();

    // Validate DAG before execution
    const { valid, cycles } = graph.validateDAG();
    if (!valid) {
      console.error(
        `[PLAN-EXEC] Invalid DAG — cycles detected: ${cycles.join(", ")}`,
      );
      const failResult = this.buildResult(
        planId,
        graph,
        Date.now() - totalStart,
      );
      this.tracer.completeExecution(planId, failResult.outputs, false);
      return failResult;
    }

    // Stage 3A. Restore nodes completed by an earlier run before scheduling.
    if (options.completedNodes) {
      this.applyCompletedNodes(graph, options.completedNodes);
    }

    // Stage 3A-4C. Make the run's signal visible to every agent call made
    // for its nodes, so an abort reaches the LLM request. Propagation only:
    // the signal is the run's existing AbortSignal.
    const runAgent: typeof agentExecutor = options.signal
      ? (agentType, input) =>
          runWithExecutionSignal(options.signal, () =>
            agentExecutor(agentType, input),
          )
      : agentExecutor;

    // Execute until no more ready nodes
    while (!graph.isComplete()) {
      const readyNodes = graph.getReadyNodes();
      if (readyNodes.length === 0) {
        // Every remaining node is waiting on a dependency that did not
        // complete. Say so on each node instead of leaving them `pending`,
        // which reads as "still queued" and left the run with no stated
        // reason: nothing done, nothing failed, and nothing explaining why.
        recordBlockedNodes(graph, "Blocked before execution");
        break;
      }

      // Execute ready nodes (sequentially for now; parallel support is structural)
      for (const node of readyNodes) {
        const boundary = options.signal?.aborted
          ? "cancel"
          : (options.boundary?.() ?? "run");
        if (boundary !== "run") {
          return this.stopAtBoundary(planId, graph, boundary, totalStart);
        }

        await this.executeNode(
          planId,
          node,
          graph,
          runAgent,
          projectId,
          maxRetries,
          options.serviceExecutor,
          {
            memory: options.memory !== false,
            adaptiveSelection: options.adaptiveSelection !== false,
          },
        );

        if (node.status === "done" && options.onNodeCompleted) {
          await options.onNodeCompleted(node.id, node.output ?? {});
        }

        // Stage 3A-4C. An abort during this node means it did not complete.
        // It is recorded as failed (never done), so no false completion is
        // reported; the next boundary stops the run.
        // An interrupted node is a cancel, not a failure: stop as cancelled
        // before the stopOnFailure check can report it as a failed run.
        if (options.signal?.aborted && node.status !== "done") {
          if (node.status !== "failed") {
            graph.markFailed(node.id, "Cancelled while running", 0);
          }
          return this.stopAtBoundary(planId, graph, "cancel", totalStart);
        }

        if (stopOnFailure && node.status === "failed") {
          console.log(
            `[PLAN-EXEC] Stopped on failure | Node: ${node.id} | agent=${node.agent}`,
          );
          recordBlockedNodes(
            graph,
            `Not reached: execution stopped after ${node.id} failed`,
          );
          const failResult = this.buildResult(
            planId,
            graph,
            Date.now() - totalStart,
          );
          this.tracer.completeExecution(planId, failResult.outputs, false);
          await this.emitPipelineFailed(
            planId,
            "Pipeline stopped on node failure",
            projectId,
            {
              stepId: node.id,
              agentId: node.agent,
              stage: node.type,
              failedReason: node.error,
            },
          );
          return failResult;
        }
      }
    }

    if (options.signal?.aborted) {
      return this.stopAtBoundary(planId, graph, "cancel", totalStart);
    }

    const result = this.buildResult(planId, graph, Date.now() - totalStart);
    console.log(
      `[PLAN-EXEC] Complete | Plan: ${planId} | Success: ${result.success} | Duration: ${result.totalDurationMs}ms`,
    );

    // Emit trace: plan completed
    this.tracer.completeExecution(planId, result.outputs, result.success);
    const metadata = {
      success: result.success,
      totalDurationMs: result.totalDurationMs,
      completedSteps: result.completedNodes,
      failedSteps: result.failedNodes,
    };

    if (result.success) {
      await this.emitPipelineCompleted(
        planId,
        result.outputs,
        projectId,
        metadata,
      );
    } else {
      console.error(
        `[PLAN-EXEC] Pipeline failed | pipelineId=${planId} | projectId=${projectId ?? "unknown"} | failedSteps=${result.failedNodes} | completedSteps=${result.completedNodes}`,
      );
      await this.emitPipelineFailed(
        planId,
        "Pipeline completed with failures",
        projectId,
        metadata,
      );
    }

    return result;
  }

  private async executeNode(
    pipelineId: string,
    node: TaskNode,
    graph: TaskGraph,
    agentExecutor: (
      agentType: string,
      input: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>,
    projectId?: string,
    maxRetries = 1,
    serviceExecutor?: ServiceExecutorFn,
    policy: { memory: boolean; adaptiveSelection: boolean } = {
      memory: true,
      adaptiveSelection: true,
    },
  ): Promise<void> {
    if (node.kind === "service") {
      return this.executeServiceNode(
        pipelineId,
        node,
        graph,
        serviceExecutor,
        projectId,
      );
    }
    graph.markRunning(node.id);
    const start = Date.now();

    // Trace: node started
    this.tracer.traceNodeStart(node.id, node.id, node.agent, node.input);

    // Build input: node input + accumulated outputs from completed dependencies
    const accumulatedOutputs = graph.getAccumulatedOutputs();
    let input: Record<string, unknown> = {
      ...node.input,
      ...accumulatedOutputs,
    };

    // Memory injection: retrieve relevant memory for this agent
    if (policy.memory)
      try {
        const memory = await this.memoryBridge.retrieveForAgent(
          node.agent,
          input,
          projectId,
        );
        if (Object.keys(memory.merged).length > 0) {
          input = { ...input, _memory: memory.merged };
          // Trace: memory injected
          this.tracer.traceMemoryInjection(
            node.id,
            node.id,
            node.agent,
            memory.merged,
          );
        }
      } catch {
        /* non-blocking */
      }

    // Execute with retry + adaptive agent selection
    let attempts = 0;
    let activeAgent = node.agent;

    // Adaptive agent selection (non-breaking: falls back to assigned agent)
    if (policy.adaptiveSelection)
      try {
        const allAgents = graph
          .getAllNodes()
          .filter((n) => n.kind !== "service")
          .map((n) => n.agent);
        const uniqueAgents = [...new Set(allAgents)];
        const selection = this.decisionEngine.selectAgent({
          taskType: node.type,
          assignedAgent: node.agent,
          availableAgents: uniqueAgents,
          contextKeys: Object.keys(input).slice(0, 10),
        });
        activeAgent = selection.selectedAgent;
      } catch {
        /* Decision engine errors are non-blocking — use assigned agent */
      }

    while (attempts < maxRetries) {
      attempts++;
      try {
        await this.emitStepStarted(pipelineId, node.id, activeAgent, projectId);
        const output = await agentExecutor(activeAgent, input);
        if (output._failed === true) {
          throw new Error(
            typeof output._error === "string"
              ? output._error
              : `${activeAgent} returned a failed result`,
          );
        }
        // `_skipped` means no agent ran — the registry returns it for a name
        // it does not know. Treating that as a completed node reported work
        // that never happened: a plan naming only agents that do not exist
        // finished "successfully" with every node marked done.
        if (output._skipped === true) {
          throw new Error(
            typeof output._reason === "string"
              ? output._reason
              : `${activeAgent} did not run`,
          );
        }
        const durationMs = Date.now() - start;

        // Evaluate output quality
        const { evaluation } = await this.evaluator.evaluate(
          activeAgent,
          output,
          {
            expectedKeys:
              Object.keys(node.input).length > 0 ? undefined : undefined,
            taskDescription: node.type,
          },
        );

        // Trace: evaluation scored
        this.tracer.traceEvaluation(
          node.id,
          node.id,
          activeAgent,
          evaluation.score.quality,
          evaluation.passed,
        );

        // Record execution result for future adaptive decisions
        this.decisionEngine.recordExecution({
          agent: activeAgent,
          taskType: node.type,
          executionId: node.id,
          nodeId: node.id,
          success: true,
          quality: evaluation.score.quality,
          durationMs,
          contextKeys: Object.keys(input).slice(0, 10),
          timestamp: Date.now(),
        });

        // Store in memory for future use
        await this.memoryBridge.storeFromAgent(
          activeAgent,
          input,
          output,
          projectId,
        );

        graph.markDone(node.id, output, durationMs, {
          quality: evaluation.score.quality,
          passed: evaluation.passed,
        });

        await this.emitStepCompleted(
          pipelineId,
          node.id,
          activeAgent,
          output,
          projectId,
        );

        // Trace: node completed
        this.tracer.traceNodeComplete(
          node.id,
          node.id,
          activeAgent,
          output,
          durationMs,
          evaluation.score.quality,
          evaluation.passed,
        );

        return;
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);

        // Record failure for learning
        this.decisionEngine.recordExecution({
          agent: activeAgent,
          taskType: node.type,
          executionId: node.id,
          nodeId: node.id,
          success: false,
          quality: 0,
          durationMs: Date.now() - start,
          contextKeys: Object.keys(input).slice(0, 10),
          timestamp: Date.now(),
        });

        // Attempt adaptive fallback before exhausting retries
        if (attempts < maxRetries) {
          const allAgents = graph
            .getAllNodes()
            .filter((n) => n.kind !== "service")
            .map((n) => n.agent);
          const uniqueAgents = [...new Set(allAgents)];
          const fallback = this.decisionEngine.requestFallback({
            nodeId: node.id,
            failedAgent: activeAgent,
            taskType: node.type,
            availableAgents: uniqueAgents,
            contextKeys: Object.keys(input).slice(0, 10),
          });

          if (fallback) {
            console.log(
              `[PLAN-EXEC] Agent fallback | Node: ${node.id} | ${fallback.originalAgent} → ${fallback.fallbackAgent}`,
            );
            activeAgent = fallback.fallbackAgent;
          }
        }

        if (attempts >= maxRetries) {
          const durationMs = Date.now() - start;
          graph.markFailed(node.id, error, durationMs);
          console.error(
            `[PLAN-EXEC] Step failed | pipelineId=${pipelineId} | projectId=${projectId ?? "unknown"} | stepId=${node.id} | agent=${activeAgent} | error=${error}`,
          );
          if (err instanceof Error && err.stack) {
            console.error(err.stack);
          }

          await this.emitStepFailed(
            pipelineId,
            node.id,
            activeAgent,
            error,
            projectId,
          );

          // Trace: node failed
          this.tracer.traceNodeFailed(
            node.id,
            node.id,
            activeAgent,
            error,
            durationMs,
          );
        }
      }
    }
  }

  /**
   * Stage 3A-4. Stop at a boundary. Pause leaves nodes pending so the run can
   * resume; cancel marks each unreached node skipped with the reason.
   */
  private stopAtBoundary(
    planId: string,
    graph: TaskGraph,
    decision: "pause" | "cancel",
    totalStart: number,
  ): PlanExecutionResult {
    if (decision === "cancel") {
      for (const node of graph.getAllNodes()) {
        if (node.status === "pending" || node.status === "ready") {
          graph.markSkipped(node.id, "Cancelled before execution");
        }
      }
    }
    const result = this.buildResult(planId, graph, Date.now() - totalStart);
    return {
      ...result,
      stopReason: decision === "pause" ? "paused" : "cancelled",
    };
  }

  private buildResult(
    planId: string,
    graph: TaskGraph,
    totalDurationMs: number,
  ): PlanExecutionResult {
    const stats = graph.getStats();
    return {
      planId,
      graph,
      success: !graph.hasFailed() && stats.done === stats.total,
      completedNodes: stats.done,
      failedNodes: stats.failed,
      skippedNodes: stats.skipped,
      totalDurationMs,
      outputs: graph.getAccumulatedOutputs(),
    };
  }

  /**
   * Stage 3A. Runs one deterministic service node once. No agent, memory,
   * LLM evaluation or adaptive selection applies. Its output feeds dependents
   * the same way an agent's output does.
   */
  private async executeServiceNode(
    pipelineId: string,
    node: TaskNode,
    graph: TaskGraph,
    serviceExecutor: ServiceExecutorFn | undefined,
    projectId?: string,
  ): Promise<void> {
    graph.markRunning(node.id);
    const start = Date.now();
    await this.emitStepStarted(pipelineId, node.id, node.agent, projectId);
    try {
      if (!serviceExecutor) {
        throw new Error(
          `service node "${node.id}" (${node.agent}) has no service executor; refusing to run it without one`,
        );
      }
      const input = { ...node.input, ...graph.getAccumulatedOutputs() };
      const output = await serviceExecutor(node.agent, input);
      if (output._failed === true) {
        throw new Error(
          typeof output._error === "string"
            ? output._error
            : `${node.agent} service failed`,
        );
      }
      graph.markDone(node.id, output, Date.now() - start);
      await this.emitStepCompleted(
        pipelineId,
        node.id,
        node.agent,
        output,
        projectId,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      graph.markFailed(node.id, message, Date.now() - start);
      await this.emitStepFailed(
        pipelineId,
        node.id,
        node.agent,
        message,
        projectId,
      );
    }
  }

  /**
   * Stage 3A. Mark already-completed nodes as done with their recorded output.
   * Refuses an unknown node id, because a stale or foreign id would otherwise
   * skip nothing and hide the mismatch.
   */
  private applyCompletedNodes(
    graph: TaskGraph,
    completed: ReadonlyMap<string, Record<string, unknown>>,
  ): void {
    for (const [nodeId, output] of completed) {
      if (!graph.getNode(nodeId)) {
        throw new Error(
          `completedNodes names node "${nodeId}", which is not in the plan`,
        );
      }
      graph.markDone(nodeId, output, 0);
    }
  }

  private async emitPipelineStarted(
    pipelineId: string,
    projectId?: string,
  ): Promise<void> {
    if (!this.events) return;
    await this.events.emitPipelineStarted(pipelineId, projectId);
  }

  private async emitStepStarted(
    pipelineId: string,
    stepId: string,
    agentId: string,
    projectId?: string,
  ): Promise<void> {
    if (!this.events) return;
    await this.events.emitStepStarted(pipelineId, stepId, agentId, projectId);
  }

  private async emitStepCompleted(
    pipelineId: string,
    stepId: string,
    agentId: string,
    output?: Record<string, unknown>,
    projectId?: string,
  ): Promise<void> {
    if (!this.events) return;
    await this.events.emitStepCompleted(
      pipelineId,
      stepId,
      agentId,
      output,
      projectId,
    );
  }

  private async emitStepFailed(
    pipelineId: string,
    stepId: string,
    agentId: string,
    error: string,
    projectId?: string,
  ): Promise<void> {
    if (!this.events) return;
    await this.events.emitStepFailed(
      pipelineId,
      stepId,
      agentId,
      error,
      projectId,
    );
  }

  private async emitPipelineCompleted(
    pipelineId: string,
    outputs: Record<string, unknown>,
    projectId?: string,
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    if (!this.events) return;
    await this.events.emitPipelineCompleted(
      pipelineId,
      outputs,
      projectId,
      metadata,
    );
  }

  private async emitPipelineFailed(
    pipelineId: string,
    error: string,
    projectId?: string,
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    if (!this.events) return;
    await this.events.emitPipelineFailed(
      pipelineId,
      error,
      projectId,
      metadata,
    );
  }

  getEvaluator(): AgentEvaluator {
    return this.evaluator;
  }

  getMemoryBridge(): AgentMemoryBridge {
    return this.memoryBridge;
  }

  getDecisionEngine(): AgentDecisionEngine {
    return this.decisionEngine;
  }
}
