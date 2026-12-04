/**
 * Owns the Claude Code pty processes.
 *
 * Invariants:
 *  - at most one live session per (userId, projectId); `open` on a live session
 *    attaches to it and NEVER spawns a second process
 *  - input is applied exactly once: each chunk carries a strictly increasing
 *    `seq`; duplicates are acknowledged but not written
 *  - output is sequenced and kept in a bounded ring buffer so a reconnecting
 *    client can resume from the last sequence number it rendered
 *  - process handles live only here, never in durable state
 */

import { randomUUID } from "node:crypto";
import {
  assertSafeSpawnArgs,
  buildChildEnv,
  CLAUDE_SPAWN_ARGS,
  resolveClaudeConfigDir,
  type TerminalConfig,
} from "./terminalConfig";
import type { TranscriptEntry } from "./transcriptParser";
import { TranscriptTailer } from "./transcriptTailer";
import type { PtyFactory, PtyHandle } from "./ptyTypes";
import { resolveProjectWorkspace } from "./workspacePath";

export const MAX_INPUT_CHARS = 16 * 1024;
const MAX_BUFFER_CHARS = 256 * 1024;
const MAX_TRANSCRIPT_ENTRIES = 500;
const MIN_COLS = 20;
const MAX_COLS = 500;
const MIN_ROWS = 5;
const MAX_ROWS = 200;

export type SessionStatus = "running" | "exited";

export interface OutputChunk {
  seq: number;
  data: string;
}

export interface SessionSubscriber {
  onOutput(chunk: OutputChunk): void;
  onExit(info: { exitCode: number; signal?: number }): void;
  onDetached(reason: "taken_over" | "closed"): void;
  /** A new transcript entry (read-only view of the Claude Code session). */
  onTranscript?(entry: TranscriptEntry): void;
}

export interface SessionSnapshot {
  sessionId: string;
  status: SessionStatus;
  exitCode: number | null;
  /** Chunks the client has not seen (seq > sinceOutputSeq). */
  replay: OutputChunk[];
  /** True when older output was dropped before `sinceOutputSeq`. */
  truncated: boolean;
  lastOutputSeq: number;
  lastInputSeq: number;
  /** Transcript entries the client has not seen (seq > sinceTranscriptSeq). */
  transcriptReplay: TranscriptEntry[];
  transcriptTruncated: boolean;
  lastTranscriptSeq: number;
  /** True when a new process was spawned by this call. */
  created: boolean;
}

export type OpenFailure =
  | "invalid_project_id"
  | "workspace_unavailable"
  | "workspace_escape"
  | "session_limit"
  | "spawn_failed"
  | "terminal_disabled";

export type InputResult =
  | { ok: true; duplicate: boolean; lastInputSeq: number }
  | {
      ok: false;
      code:
        | "no_session"
        | "session_exited"
        | "input_out_of_order"
        | "input_too_large"
        | "invalid_input";
      expected?: number;
    };

interface Session {
  id: string;
  key: string;
  userId: string;
  projectId: string;
  pty: PtyHandle;
  status: SessionStatus;
  exitCode: number | null;
  chunks: OutputChunk[];
  bufferedChars: number;
  outputSeq: number;
  inputSeq: number;
  subscriber: SessionSubscriber | null;
  transcript: TranscriptTailer | null;
  transcriptEntries: TranscriptEntry[];
  transcriptSeq: number;
  graceTimer: NodeJS.Timeout | null;
  idleTimer: NodeJS.Timeout | null;
  removeTimer: NodeJS.Timeout | null;
}

export class TerminalOpenError extends Error {
  constructor(public readonly code: OpenFailure) {
    super(code);
    this.name = "TerminalOpenError";
  }
}

const sessionKey = (userId: string, projectId: string) =>
  `${userId}\u0000${projectId}`;

function clamp(value: unknown, min: number, max: number, fallback: number) {
  const n =
    typeof value === "number" && Number.isFinite(value)
      ? Math.trunc(value)
      : fallback;
  return Math.min(max, Math.max(min, n));
}

export class PtySessionManager {
  private readonly sessions = new Map<string, Session>();
  private readonly opening = new Map<string, Promise<SessionSnapshot>>();
  private readonly exitHook = () => this.killAllSync();

  constructor(
    private readonly config: TerminalConfig,
    private readonly factory: PtyFactory,
    private readonly env: NodeJS.ProcessEnv = process.env,
  ) {
    process.once("exit", this.exitHook);
  }

  get liveSessionCount(): number {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.status === "running") count += 1;
    }
    return count;
  }

  hasLiveSession(userId: string, projectId: string): boolean {
    return (
      this.sessions.get(sessionKey(userId, projectId))?.status === "running"
    );
  }

  /** Attach to an existing session without ever spawning. */
  attach(
    userId: string,
    projectId: string,
    subscriber: SessionSubscriber,
    sinceOutputSeq = 0,
    sinceTranscriptSeq = 0,
  ): SessionSnapshot | null {
    const session = this.sessions.get(sessionKey(userId, projectId));
    if (!session) return null;
    this.bind(session, subscriber);
    return this.snapshot(session, sinceOutputSeq, false, sinceTranscriptSeq);
  }

  /**
   * Attach to the live session, or spawn exactly one. Concurrent calls for the
   * same (user, project) share one spawn.
   */
  async open(
    userId: string,
    projectId: string,
    subscriber: SessionSubscriber,
    dims: { cols?: unknown; rows?: unknown },
    sinceOutputSeq = 0,
    sinceTranscriptSeq = 0,
  ): Promise<SessionSnapshot> {
    const key = sessionKey(userId, projectId);
    const existing = this.sessions.get(key);
    if (existing && existing.status === "running") {
      this.bind(existing, subscriber);
      return this.snapshot(existing, sinceOutputSeq, false, sinceTranscriptSeq);
    }

    const inFlight = this.opening.get(key);
    if (inFlight) {
      await inFlight.catch(() => undefined);
      const session = this.sessions.get(key);
      if (session && session.status === "running") {
        this.bind(session, subscriber);
        return this.snapshot(
          session,
          sinceOutputSeq,
          false,
          sinceTranscriptSeq,
        );
      }
      throw new TerminalOpenError("spawn_failed");
    }

    const spawning = this.spawn(userId, projectId, subscriber, dims);
    this.opening.set(key, spawning);
    try {
      return await spawning;
    } finally {
      this.opening.delete(key);
    }
  }

  private async spawn(
    userId: string,
    projectId: string,
    subscriber: SessionSubscriber,
    dims: { cols?: unknown; rows?: unknown },
  ): Promise<SessionSnapshot> {
    if (
      !this.config.enabled ||
      !this.config.command ||
      !this.config.workspaceRoot
    ) {
      throw new TerminalOpenError("terminal_disabled");
    }
    if (this.liveSessionCount >= this.config.maxSessions) {
      throw new TerminalOpenError("session_limit");
    }
    const workspace = resolveProjectWorkspace(
      this.config.workspaceRoot,
      projectId,
    );
    if (!workspace.ok) throw new TerminalOpenError(workspace.code);

    assertSafeSpawnArgs(CLAUDE_SPAWN_ARGS);
    const key = sessionKey(userId, projectId);
    // A finished session is replaced; its record only existed to show the exit.
    const previous = this.sessions.get(key);
    if (previous) this.dispose(previous);

    const childEnv = buildChildEnv(this.env);
    const spawnedAt = Date.now();
    let pty: PtyHandle;
    try {
      pty = await this.factory({
        file: this.config.command,
        args: CLAUDE_SPAWN_ARGS,
        cwd: workspace.dir,
        env: childEnv,
        cols: clamp(dims.cols, MIN_COLS, MAX_COLS, 100),
        rows: clamp(dims.rows, MIN_ROWS, MAX_ROWS, 30),
      });
    } catch {
      throw new TerminalOpenError("spawn_failed");
    }

    const session: Session = {
      id: randomUUID(),
      key,
      userId,
      projectId,
      pty,
      status: "running",
      exitCode: null,
      chunks: [],
      bufferedChars: 0,
      outputSeq: 0,
      inputSeq: 0,
      subscriber: null,
      transcript: null,
      transcriptEntries: [],
      transcriptSeq: 0,
      graceTimer: null,
      idleTimer: null,
      removeTimer: null,
    };
    this.sessions.set(key, session);

    // Read-only view of this session's own transcript (see transcriptTailer.ts).
    const configDir = resolveClaudeConfigDir(childEnv);
    if (configDir) {
      session.transcript = new TranscriptTailer({
        cwd: workspace.dir,
        configDir,
        spawnedAt,
        onEntry: (entry) => this.pushTranscript(session, entry),
      });
      session.transcript.start();
    }

    pty.onData((data) => this.pushOutput(session, data));
    pty.onExit((event) => this.handleExit(session, event));
    this.bind(session, subscriber);
    this.armIdle(session);
    return this.snapshot(session, 0, true, 0);
  }

  write(
    userId: string,
    projectId: string,
    seq: unknown,
    data: unknown,
  ): InputResult {
    const session = this.sessions.get(sessionKey(userId, projectId));
    if (!session) return { ok: false, code: "no_session" };
    if (session.status !== "running")
      return { ok: false, code: "session_exited" };
    if (
      typeof data !== "string" ||
      !Number.isInteger(seq) ||
      (seq as number) < 1
    ) {
      return { ok: false, code: "invalid_input" };
    }
    if (data.length > MAX_INPUT_CHARS)
      return { ok: false, code: "input_too_large" };

    const incoming = seq as number;
    if (incoming <= session.inputSeq) {
      // Already applied (client resent after a reconnect): acknowledge only.
      return { ok: true, duplicate: true, lastInputSeq: session.inputSeq };
    }
    if (incoming !== session.inputSeq + 1) {
      return {
        ok: false,
        code: "input_out_of_order",
        expected: session.inputSeq + 1,
      };
    }
    session.inputSeq = incoming;
    session.pty.write(data);
    this.armIdle(session);
    return { ok: true, duplicate: false, lastInputSeq: session.inputSeq };
  }

  resize(
    userId: string,
    projectId: string,
    cols: unknown,
    rows: unknown,
  ): boolean {
    const session = this.sessions.get(sessionKey(userId, projectId));
    if (!session || session.status !== "running") return false;
    try {
      session.pty.resize(
        clamp(cols, MIN_COLS, MAX_COLS, 100),
        clamp(rows, MIN_ROWS, MAX_ROWS, 30),
      );
      return true;
    } catch {
      return false;
    }
  }

  /** Client went away: keep the process for the reconnect window. */
  detach(
    userId: string,
    projectId: string,
    subscriber: SessionSubscriber,
  ): void {
    const session = this.sessions.get(sessionKey(userId, projectId));
    if (!session || session.subscriber !== subscriber) return;
    session.subscriber = null;
    this.armGrace(session);
  }

  /** User ended the session on purpose. */
  close(userId: string, projectId: string): boolean {
    const session = this.sessions.get(sessionKey(userId, projectId));
    if (!session) return false;
    this.kill(session);
    this.dispose(session);
    return true;
  }

  shutdown(): void {
    for (const session of [...this.sessions.values()]) {
      this.end(session);
    }
    process.removeListener("exit", this.exitHook);
  }

  private killAllSync(): void {
    for (const session of this.sessions.values()) this.kill(session);
  }

  private bind(session: Session, subscriber: SessionSubscriber): void {
    if (session.subscriber && session.subscriber !== subscriber) {
      session.subscriber.onDetached("taken_over");
    }
    session.subscriber = subscriber;
    if (session.graceTimer) {
      clearTimeout(session.graceTimer);
      session.graceTimer = null;
    }
  }

  private snapshot(
    session: Session,
    sinceOutputSeq: number,
    created: boolean,
    sinceTranscriptSeq: number,
  ): SessionSnapshot {
    const since =
      Number.isInteger(sinceOutputSeq) && sinceOutputSeq > 0
        ? sinceOutputSeq
        : 0;
    const sinceTranscript =
      Number.isInteger(sinceTranscriptSeq) && sinceTranscriptSeq > 0
        ? sinceTranscriptSeq
        : 0;
    const firstTranscriptSeq =
      session.transcriptEntries[0]?.seq ?? session.transcriptSeq + 1;
    const firstSeq = session.chunks[0]?.seq ?? session.outputSeq + 1;
    return {
      sessionId: session.id,
      status: session.status,
      exitCode: session.exitCode,
      replay: session.chunks.filter((chunk) => chunk.seq > since),
      truncated: since + 1 < firstSeq && session.outputSeq > 0,
      lastOutputSeq: session.outputSeq,
      lastInputSeq: session.inputSeq,
      transcriptReplay: session.transcriptEntries.filter(
        (entry) => entry.seq > sinceTranscript,
      ),
      transcriptTruncated:
        sinceTranscript + 1 < firstTranscriptSeq && session.transcriptSeq > 0,
      lastTranscriptSeq: session.transcriptSeq,
      created,
    };
  }

  private pushTranscript(session: Session, entry: TranscriptEntry): void {
    session.transcriptSeq = entry.seq;
    session.transcriptEntries.push(entry);
    while (session.transcriptEntries.length > MAX_TRANSCRIPT_ENTRIES) {
      session.transcriptEntries.shift();
    }
    try {
      session.subscriber?.onTranscript?.(entry);
    } catch {
      // A broken subscriber must not break the tailer.
    }
  }

  private pushOutput(session: Session, data: string): void {
    session.outputSeq += 1;
    const chunk = { seq: session.outputSeq, data };
    session.chunks.push(chunk);
    session.bufferedChars += data.length;
    while (
      session.bufferedChars > MAX_BUFFER_CHARS &&
      session.chunks.length > 1
    ) {
      const dropped = session.chunks.shift()!;
      session.bufferedChars -= dropped.data.length;
    }
    try {
      session.subscriber?.onOutput(chunk);
    } catch {
      // A broken subscriber must not break the pty data callback.
    }
  }

  private handleExit(
    session: Session,
    event: { exitCode: number; signal?: number },
  ): void {
    if (session.status === "exited") return;
    session.status = "exited";
    session.exitCode = event.exitCode;
    session.transcript?.stop(); // one last read, so the final messages arrive
    this.clearTimers(session);
    try {
      session.subscriber?.onExit(event);
    } catch {
      // The client connection is already gone.
    }
    // Keep the record briefly so a reconnecting client can still see the exit.
    session.removeTimer = setTimeout(
      () => this.dispose(session),
      this.config.detachGraceMs,
    );
    session.removeTimer.unref?.();
  }

  private armIdle(session: Session): void {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => this.end(session), this.config.idleMs);
    session.idleTimer.unref?.();
  }

  private armGrace(session: Session): void {
    if (session.graceTimer) clearTimeout(session.graceTimer);
    session.graceTimer = setTimeout(
      () => this.end(session, false),
      this.config.detachGraceMs,
    );
    session.graceTimer.unref?.();
  }

  /**
   * Terminate a session no matter what: tell the client, kill the process and
   * drop the record. Each step is isolated, so a failure in one (a socket that
   * is already gone, a pty that refuses to die) can neither skip the others nor
   * escape from a timer or signal handler and take the backend down.
   */
  private end(session: Session, notify = true): void {
    if (notify) {
      try {
        session.subscriber?.onDetached("closed");
      } catch {
        // The client connection is already gone.
      }
    }
    this.kill(session);
    this.dispose(session);
  }

  private kill(session: Session): void {
    if (session.status !== "running") return;
    session.status = "exited";
    session.transcript?.stop();
    try {
      session.pty.kill();
    } catch (error) {
      // Never let a pty failure reach the process: log the kind only, no content.
      console.warn(
        `[terminal] pty kill failed (${error instanceof Error ? error.name : "error"})`,
      );
    }
  }

  private clearTimers(session: Session): void {
    for (const timer of [
      session.graceTimer,
      session.idleTimer,
      session.removeTimer,
    ]) {
      if (timer) clearTimeout(timer);
    }
    session.graceTimer = null;
    session.idleTimer = null;
    session.removeTimer = null;
  }

  private dispose(session: Session): void {
    session.transcript?.stop();
    this.clearTimers(session);
    if (this.sessions.get(session.key) === session)
      this.sessions.delete(session.key);
  }
}
