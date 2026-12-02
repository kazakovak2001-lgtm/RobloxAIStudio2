/**
 * RunRegistry.ts
 *
 * Stage 3A-4D. Owns one RunLifecycle per plan run, so a lifecycle request
 * can find the run it targets. Each run gets its own AbortController (inside
 * its RunLifecycle); the registry only holds the lifecycle and never shares a
 * controller between runs.
 *
 * Tenant rule (security.md): the key is composite, `${projectId}:${runId}`,
 * and every lookup requires the caller's projectId. A run id alone never
 * resolves, so a request cannot cancel another project's run.
 */

import {
  RunLifecycle,
  type LifecycleOutcome,
  type LifecycleRequest,
} from "./RunLifecycle";

export class RunRegistry {
  private readonly runs = new Map<string, RunLifecycle>();

  private key(projectId: string, runId: string): string {
    return `${projectId}:${runId}`;
  }

  /**
   * Start tracking a run. A run id that is already tracked in this project is
   * refused, so a second start cannot replace a live run's lifecycle.
   */
  create(projectId: string, runId: string): RunLifecycle | null {
    const key = this.key(projectId, runId);
    if (this.runs.has(key)) return null;
    const lifecycle = new RunLifecycle();
    this.runs.set(key, lifecycle);
    return lifecycle;
  }

  /** The lifecycle for a run in this project, or null. */
  get(projectId: string, runId: string): RunLifecycle | null {
    return this.runs.get(this.key(projectId, runId)) ?? null;
  }

  /**
   * Apply a lifecycle request to a run in this project. A run that is not
   * tracked here is refused, never guessed at.
   */
  request(
    projectId: string,
    runId: string,
    kind: LifecycleRequest,
  ): LifecycleOutcome {
    const lifecycle = this.get(projectId, runId);
    if (!lifecycle) {
      return {
        accepted: false,
        state: "finished",
        reason: "run not found in this project",
      };
    }
    return lifecycle.request(kind);
  }

  /**
   * Stop tracking a run once it has ended. Its lifecycle is finished first, so
   * a request that arrives after release is refused, not applied to nothing.
   */
  release(projectId: string, runId: string): boolean {
    const key = this.key(projectId, runId);
    const lifecycle = this.runs.get(key);
    if (!lifecycle) return false;
    lifecycle.finish();
    this.runs.delete(key);
    return true;
  }

  /** Number of runs currently tracked, for cleanup checks. */
  size(): number {
    return this.runs.size;
  }
}
