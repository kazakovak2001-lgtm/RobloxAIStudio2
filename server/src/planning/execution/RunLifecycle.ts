/**
 * RunLifecycle.ts
 *
 * Stage 3A-4B. The lifecycle of one plan run: pause, resume and cancel
 * requests, serialized per run.
 *
 * Rules (owner-approved):
 * - cancel wins over pause. Once cancel is accepted the run never resumes.
 * - pause is rejected after cancel.
 * - resume is rejected during or after cancel.
 * - a repeated request that matches the current state is idempotent: it is
 *   accepted and changes nothing.
 *
 * Requests are applied synchronously in arrival order. Because a request is
 * a state transition, not an awaited side effect, two requests cannot
 * interleave inside one. Checkpoint writes are owned by PlanExecutor and are
 * awaited before the next node starts, so a boundary never reads a state that
 * a write is still changing.
 */

export type RunState = "running" | "paused" | "cancelled" | "finished";

export type LifecycleRequest = "pause" | "resume" | "cancel";

export type LifecycleOutcome =
  /** The request changed the state. */
  | {
      readonly accepted: true;
      readonly changed: true;
      readonly state: RunState;
    }
  /** The request was valid and already in effect. */
  | {
      readonly accepted: true;
      readonly changed: false;
      readonly state: RunState;
    }
  /** The request is refused in the current state. */
  | {
      readonly accepted: false;
      readonly state: RunState;
      readonly reason: string;
    };

export class RunLifecycle {
  private state: RunState = "running";
  private readonly controller = new AbortController();

  /** The state now. */
  current(): RunState {
    return this.state;
  }

  /** Signal that aborts when cancel is accepted. */
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** Apply one request. Synchronous, so requests cannot interleave. */
  request(kind: LifecycleRequest): LifecycleOutcome {
    if (this.state === "finished") {
      return refused(this.state, `run already finished; ${kind} refused`);
    }

    if (kind === "cancel") {
      if (this.state === "cancelled") {
        return accepted(this.state, false);
      }
      this.state = "cancelled";
      this.controller.abort(new Error("run cancelled"));
      return accepted(this.state, true);
    }

    if (kind === "pause") {
      if (this.state === "cancelled") {
        return refused(this.state, "pause refused: run was cancelled");
      }
      if (this.state === "paused") return accepted(this.state, false);
      this.state = "paused";
      return accepted(this.state, true);
    }

    // resume
    if (this.state === "cancelled") {
      return refused(this.state, "resume refused: run was cancelled");
    }
    if (this.state === "running") return accepted(this.state, false);
    this.state = "running";
    return accepted(this.state, true);
  }

  /** Mark the run as ended normally or by failure. A finished run is final. */
  finish(): void {
    if (this.state !== "cancelled") this.state = "finished";
  }

  /**
   * Boundary decision for PlanExecutor. Cancel is reported before pause, so a
   * run that was both paused and cancelled stops as cancelled.
   */
  boundary(): "run" | "pause" | "cancel" {
    if (this.state === "cancelled") return "cancel";
    if (this.state === "paused") return "pause";
    return "run";
  }
}

function accepted(state: RunState, changed: boolean): LifecycleOutcome {
  return changed
    ? { accepted: true, changed: true, state }
    : { accepted: true, changed: false, state };
}

function refused(state: RunState, reason: string): LifecycleOutcome {
  return { accepted: false, state, reason };
}
