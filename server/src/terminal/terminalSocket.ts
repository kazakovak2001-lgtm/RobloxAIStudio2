/**
 * Socket.IO namespace `/terminal` for the interactive Claude Code session.
 *
 * Authentication here is deliberately independent of the general-purpose
 * `io.use` middleware, which skips authentication outside production. This
 * namespace NEVER skips it, regardless of NODE_ENV:
 *   1. the feature flag must be on
 *   2. the browser Origin must be an allowed frontend origin
 *   3. a real session token (handshake auth or the httpOnly cookie, never the
 *      URL query) must validate and not be expired
 *   4. only then is `socket.data.user` set
 * Every event re-checks project ownership and fails closed with one uniform
 * error so a foreign project cannot be distinguished from a missing one.
 */

import type { Namespace, Server as SocketServer, Socket } from "socket.io";
import type { AuthSession } from "../platform/auth/AuthTypes";
import {
  MAX_INPUT_CHARS,
  PtySessionManager,
  TerminalOpenError,
  type SessionSnapshot,
  type SessionSubscriber,
} from "./PtySessionManager";
import { isValidProjectId } from "./workspacePath";
import type { TerminalConfig } from "./terminalConfig";

export const TERMINAL_NAMESPACE = "/terminal";

export interface TerminalSocketDeps {
  config: TerminalConfig;
  manager: PtySessionManager;
  validateToken: (token: string) => Promise<AuthSession | null>;
  verifyOwnership: (
    projectId: string,
    userId: string,
  ) => boolean | Promise<boolean>;
  /** Exact origins allowed to open a terminal (production frontend origins). */
  allowedOrigins: () => readonly string[];
  /** Outside production, loopback dev origins are accepted additionally. */
  allowLoopbackOrigins: boolean;
  now?: () => number;
  revalidateIntervalMs?: number;
}

export interface TerminalRuntime {
  namespace: Namespace;
  shutdown(): void;
}

interface TerminalUser {
  userId: string;
  sessionId: string;
  role: string;
  expiresAt: number;
  token: string;
}

const LOOPBACK_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
const RATE_WINDOW_MS = 5000;
const RATE_MAX_EVENTS = 400;

function readCookie(
  header: string | undefined,
  name: string,
): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) {
      try {
        return decodeURIComponent(rest.join("="));
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

type Ack = (response: Record<string, unknown>) => void;
const ackOf = (callback: unknown): Ack =>
  typeof callback === "function" ? (callback as Ack) : () => undefined;

const DENIED = {
  ok: false,
  code: "access_denied",
  message: "Terminal access denied",
};

export function registerTerminalNamespace(
  io: SocketServer,
  deps: TerminalSocketDeps,
): TerminalRuntime {
  const now = deps.now ?? Date.now;
  const namespace = io.of(TERMINAL_NAMESPACE);
  const revalidateMs = deps.revalidateIntervalMs ?? 60_000;

  namespace.use(async (socket, next) => {
    if (!deps.config.enabled) {
      next(new Error("terminal_disabled"));
      return;
    }

    const origin = socket.handshake.headers.origin;
    const authToken = socket.handshake.auth?.token;
    const explicitToken =
      typeof authToken === "string" && authToken ? authToken : undefined;
    const cookieToken = readCookie(
      socket.handshake.headers.cookie,
      "roblox_ai_token",
    );

    if (origin) {
      const allowed =
        deps.allowedOrigins().includes(origin) ||
        (deps.allowLoopbackOrigins && LOOPBACK_ORIGIN.test(origin));
      if (!allowed) {
        next(new Error("origin_not_allowed"));
        return;
      }
    } else if (!explicitToken) {
      // A cookie without an Origin is not a browser we can vouch for.
      next(new Error("origin_not_allowed"));
      return;
    }

    const token = explicitToken ?? cookieToken;
    if (!token) {
      next(new Error("authentication_required"));
      return;
    }

    let session: AuthSession | null;
    try {
      session = await deps.validateToken(token);
    } catch {
      next(new Error("authentication_unavailable"));
      return;
    }
    if (!session || !session.userId || !(session.expiresAt > now())) {
      next(new Error("invalid_or_expired_token"));
      return;
    }
    if (
      deps.config.allowedUserIds &&
      !deps.config.allowedUserIds.has(session.userId)
    ) {
      next(new Error("access_denied"));
      return;
    }

    // Identity is attached only now, after every check above passed.
    socket.data.user = {
      userId: session.userId,
      sessionId: session.sessionId,
      role: session.role,
      expiresAt: session.expiresAt,
      token,
    } satisfies TerminalUser;
    next();
  });

  const watchers = new Set<NodeJS.Timeout>();

  namespace.on("connection", (socket: Socket) => {
    const user = socket.data.user as TerminalUser;
    const attached = new Map<string, SessionSubscriber>();
    let windowStart = now();
    let events = 0;

    const subscriberFor = (projectId: string): SessionSubscriber => {
      const existing = attached.get(projectId);
      if (existing) return existing;
      const subscriber: SessionSubscriber = {
        onOutput: (chunk) =>
          socket.emit("terminal:output", {
            projectId,
            seq: chunk.seq,
            data: chunk.data,
          }),
        onExit: (info) => socket.emit("terminal:exit", { projectId, ...info }),
        // Read-only transcript entries; only this attached, authorized socket.
        onTranscript: (entry) =>
          socket.emit("terminal:transcript", { projectId, entry }),
        onDetached: (reason) => {
          attached.delete(projectId);
          socket.emit("terminal:detached", { projectId, reason });
        },
      };
      attached.set(projectId, subscriber);
      return subscriber;
    };

    const fail = (code: string, message: string) => {
      socket.emit("terminal:error", { code, message });
    };

    const expired = (): boolean => user.expiresAt <= now();

    const dropAll = () => {
      for (const [projectId, subscriber] of attached) {
        deps.manager.detach(user.userId, projectId, subscriber);
      }
      attached.clear();
    };

    const terminate = (code: string, message: string) => {
      fail(code, message);
      dropAll();
      socket.disconnect(true);
    };

    // Re-validate the stored session periodically so logout or revocation ends
    // the terminal; expiry is also checked on every event below.
    const watcher = setInterval(() => {
      void (async () => {
        if (expired()) {
          terminate("session_expired", "Session expired");
          return;
        }
        try {
          const current = await deps.validateToken(user.token);
          if (!current || current.userId !== user.userId) {
            terminate("session_revoked", "Session is no longer valid");
          } else {
            user.expiresAt = current.expiresAt;
          }
        } catch {
          terminate("authentication_unavailable", "Authentication unavailable");
        }
      })();
    }, revalidateMs);
    watcher.unref?.();
    watchers.add(watcher);

    /** Common gate for every event: expiry, rate, project id and ownership. */
    const authorize = async (
      payload: unknown,
      ack: Ack,
    ): Promise<string | null> => {
      if (expired()) {
        ack({ ok: false, code: "session_expired", message: "Session expired" });
        terminate("session_expired", "Session expired");
        return null;
      }
      const t = now();
      if (t - windowStart > RATE_WINDOW_MS) {
        windowStart = t;
        events = 0;
      }
      events += 1;
      if (events > RATE_MAX_EVENTS) {
        ack({
          ok: false,
          code: "rate_limited",
          message: "Too many terminal events",
        });
        return null;
      }
      const projectId = (payload as { projectId?: unknown } | null)?.projectId;
      if (!isValidProjectId(projectId)) {
        ack(DENIED);
        return null;
      }
      try {
        if (!(await deps.verifyOwnership(projectId, user.userId))) {
          ack(DENIED);
          return null;
        }
      } catch {
        ack(DENIED);
        return null;
      }
      return projectId;
    };

    const toAck = (snapshot: SessionSnapshot) => ({
      ok: true,
      sessionId: snapshot.sessionId,
      status: snapshot.status,
      exitCode: snapshot.exitCode,
      replay: snapshot.replay,
      truncated: snapshot.truncated,
      lastOutputSeq: snapshot.lastOutputSeq,
      lastInputSeq: snapshot.lastInputSeq,
      transcript: snapshot.transcriptReplay,
      transcriptTruncated: snapshot.transcriptTruncated,
      lastTranscriptSeq: snapshot.lastTranscriptSeq,
      created: snapshot.created,
    });

    // Reconnect path: attach to a running session, never spawn.
    socket.on(
      "terminal:attach",
      async (payload: unknown, callback: unknown) => {
        const ack = ackOf(callback);
        const projectId = await authorize(payload, ack);
        if (!projectId) return;
        const since = Number(
          (payload as { sinceOutputSeq?: unknown }).sinceOutputSeq ?? 0,
        );
        const sinceTranscript = Number(
          (payload as { sinceTranscriptSeq?: unknown }).sinceTranscriptSeq ?? 0,
        );
        const snapshot = deps.manager.attach(
          user.userId,
          projectId,
          subscriberFor(projectId),
          Number.isFinite(since) ? since : 0,
          Number.isFinite(sinceTranscript) ? sinceTranscript : 0,
        );
        if (!snapshot) {
          attached.delete(projectId);
          ack({
            ok: false,
            code: "no_session",
            message: "No running terminal session",
          });
          return;
        }
        const dims = payload as { cols?: unknown; rows?: unknown };
        if (dims.cols !== undefined && dims.rows !== undefined) {
          deps.manager.resize(user.userId, projectId, dims.cols, dims.rows);
        }
        ack(toAck(snapshot));
      },
    );

    // Explicit start. If a session is already running this attaches instead.
    socket.on("terminal:open", async (payload: unknown, callback: unknown) => {
      const ack = ackOf(callback);
      const projectId = await authorize(payload, ack);
      if (!projectId) return;
      const body = payload as {
        cols?: unknown;
        rows?: unknown;
        sinceOutputSeq?: unknown;
        sinceTranscriptSeq?: unknown;
      };
      const since = Number(body.sinceOutputSeq ?? 0);
      const sinceTranscript = Number(body.sinceTranscriptSeq ?? 0);
      try {
        const snapshot = await deps.manager.open(
          user.userId,
          projectId,
          subscriberFor(projectId),
          { cols: body.cols, rows: body.rows },
          Number.isFinite(since) ? since : 0,
          Number.isFinite(sinceTranscript) ? sinceTranscript : 0,
        );
        ack(toAck(snapshot));
      } catch (error) {
        attached.delete(projectId);
        const code =
          error instanceof TerminalOpenError ? error.code : "spawn_failed";
        ack({
          ok: false,
          code,
          message: `Terminal could not be started (${code})`,
        });
      }
    });

    socket.on("terminal:input", async (payload: unknown, callback: unknown) => {
      const ack = ackOf(callback);
      const projectId = await authorize(payload, ack);
      if (!projectId) return;
      const body = payload as { seq?: unknown; data?: unknown };
      if (typeof body.data === "string" && body.data.length > MAX_INPUT_CHARS) {
        ack({ ok: false, code: "input_too_large", message: "Input too large" });
        return;
      }
      ack(deps.manager.write(user.userId, projectId, body.seq, body.data));
    });

    socket.on(
      "terminal:resize",
      async (payload: unknown, callback: unknown) => {
        const ack = ackOf(callback);
        const projectId = await authorize(payload, ack);
        if (!projectId) return;
        const body = payload as { cols?: unknown; rows?: unknown };
        ack({
          ok: deps.manager.resize(user.userId, projectId, body.cols, body.rows),
        });
      },
    );

    socket.on(
      "terminal:detach",
      async (payload: unknown, callback: unknown) => {
        const ack = ackOf(callback);
        const projectId = await authorize(payload, ack);
        if (!projectId) return;
        const subscriber = attached.get(projectId);
        if (subscriber) deps.manager.detach(user.userId, projectId, subscriber);
        attached.delete(projectId);
        ack({ ok: true });
      },
    );

    socket.on("terminal:close", async (payload: unknown, callback: unknown) => {
      const ack = ackOf(callback);
      const projectId = await authorize(payload, ack);
      if (!projectId) return;
      attached.delete(projectId);
      ack({ ok: deps.manager.close(user.userId, projectId) });
    });

    socket.on("disconnect", () => {
      clearInterval(watcher);
      watchers.delete(watcher);
      dropAll();
    });
  });

  return {
    namespace,
    shutdown() {
      for (const watcher of watchers) clearInterval(watcher);
      watchers.clear();
      deps.manager.shutdown();
      namespace.disconnectSockets(true);
    },
  };
}
