/**
 * Claude Code terminal over real Socket.IO connections.
 *
 * The harness installs the same "allow everything" middleware the general
 * namespace uses outside production, to prove it does not reach `/terminal`,
 * and uses two users and two projects so cross-tenant assertions are not
 * vacuous.
 */

import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Server as SocketServer } from "socket.io";
import { io as connect, type Socket as ClientSocket } from "socket.io-client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuthSession } from "../platform/auth/AuthTypes";
import { PtySessionManager } from "../terminal/PtySessionManager";
import type {
  PtyFactory,
  PtyHandle,
  PtySpawnOptions,
} from "../terminal/ptyTypes";
import type { TerminalConfig } from "../terminal/terminalConfig";
import {
  registerTerminalNamespace,
  type TerminalRuntime,
} from "../terminal/terminalSocket";
import { encodeProjectDirName } from "../terminal/transcriptTailer";

class FakePty implements PtyHandle {
  pid = 1;
  written: string[] = [];
  killed = false;
  private dataListeners: Array<(d: string) => void> = [];
  private exitListeners: Array<(e: { exitCode: number }) => void> = [];
  onData(l: (d: string) => void) {
    this.dataListeners.push(l);
  }
  onExit(l: (e: { exitCode: number }) => void) {
    this.exitListeners.push(l);
  }
  write(d: string) {
    this.written.push(d);
  }
  resize() {}
  kill() {
    this.killed = true;
  }
  emit(data: string) {
    for (const l of this.dataListeners) l(data);
  }
  exit(code: number) {
    for (const l of this.exitListeners) l({ exitCode: code });
  }
}

const FRONTEND = "http://localhost:8080";
const HOUR = 3_600_000;

interface Harness {
  http: HttpServer;
  io: SocketServer;
  runtime: TerminalRuntime;
  manager: PtySessionManager;
  url: string;
  spawned: Array<{ pty: FakePty; options: PtySpawnOptions }>;
  clock: { now: number };
  sessions: Map<string, AuthSession>;
  clients: ClientSocket[];
  workspace: string;
  home: string;
  client: (opts?: {
    token?: string;
    origin?: string | null;
    cookie?: string;
  }) => ClientSocket;
}

let h: Harness;

function session(userId: string, expiresAt: number): AuthSession {
  return {
    sessionId: `s-${userId}`,
    userId,
    role: "creator",
    token: `token-${userId}`,
    createdAt: 0,
    expiresAt,
    lastActivity: 0,
  };
}

async function start(
  overrides: Partial<TerminalConfig> = {},
): Promise<Harness> {
  const workspace = mkdtempSync(path.join(tmpdir(), "terminal-socket-"));
  // The spawned Claude Code (and so the transcript reader) uses this profile.
  const home = mkdtempSync(path.join(tmpdir(), "terminal-home-"));
  const spawned: Harness["spawned"] = [];
  const factory: PtyFactory = async (options) => {
    const pty = new FakePty();
    spawned.push({ pty, options });
    return pty;
  };
  const config: TerminalConfig = {
    enabled: true,
    workspaceRoot: workspace,
    command: path.join(workspace, "claude.exe"),
    maxSessions: 4,
    idleMs: 600_000,
    detachGraceMs: 600_000,
    allowedUserIds: null,
    disabledReason: null,
    ...overrides,
  };
  const clock = { now: 1_000_000 };
  const sessions = new Map<string, AuthSession>([
    ["good-u1", session("u1", clock.now + HOUR)],
    ["good-u2", session("u2", clock.now + HOUR)],
    ["expired-u1", session("u1", clock.now - 1)],
  ]);
  const owners: Record<string, string> = { "proj-a": "u1", "proj-b": "u2" };

  const http = createServer();
  const io = new SocketServer(http, {
    cors: { origin: true, credentials: true },
  });
  // The development bypass of the general namespace. It must not apply here.
  io.use((_socket, next) => next());

  const manager = new PtySessionManager(config, factory, {
    ...process.env,
    USERPROFILE: home,
    HOME: home,
    CLAUDE_CONFIG_DIR: "",
  });
  const runtime = registerTerminalNamespace(io, {
    config,
    manager,
    validateToken: async (token) => sessions.get(token) ?? null,
    verifyOwnership: (projectId, userId) => owners[projectId] === userId,
    allowedOrigins: () => [],
    allowLoopbackOrigins: true,
    now: () => clock.now,
    revalidateIntervalMs: 50,
  });

  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/terminal`;
  const clients: ClientSocket[] = [];
  const client: Harness["client"] = (opts = {}) => {
    const extraHeaders: Record<string, string> = {};
    const origin = opts.origin === undefined ? FRONTEND : opts.origin;
    if (origin) extraHeaders.origin = origin;
    if (opts.cookie) extraHeaders.cookie = opts.cookie;
    const socket = connect(url, {
      transports: ["websocket"],
      reconnection: false,
      forceNew: true,
      auth: opts.token ? { token: opts.token } : {},
      extraHeaders,
    });
    clients.push(socket);
    return socket;
  };
  return {
    http,
    io,
    runtime,
    manager,
    url,
    spawned,
    clock,
    sessions,
    clients,
    workspace,
    home,
    client,
  };
}

const connected = (socket: ClientSocket) =>
  new Promise<void>((resolve, reject) => {
    socket.once("connect", () => resolve());
    socket.once("connect_error", (error) => reject(error));
  });

const rejection = async (socket: ClientSocket): Promise<string> => {
  try {
    await connected(socket);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("connection was unexpectedly accepted");
};

const emitAck = <T = Record<string, any>>(
  socket: ClientSocket,
  event: string,
  payload: unknown,
) =>
  new Promise<T>((resolve) =>
    socket.emit(event, payload, (response: T) => resolve(response)),
  );

const nextEvent = <T = any>(socket: ClientSocket, event: string) =>
  new Promise<T>((resolve) =>
    socket.once(event, (payload: T) => resolve(payload)),
  );

const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(async () => {
  h = await start();
});
afterEach(async () => {
  for (const socket of h.clients) socket.close();
  h.runtime.shutdown();
  await new Promise<void>((resolve) => h.io.close(() => resolve()));
  rmSync(h.workspace, { recursive: true, force: true });
  rmSync(h.home, { recursive: true, force: true });
});

describe("authentication is independent of the development bypass", () => {
  it("rejects a connection with no credentials even though the general namespace admits everyone", async () => {
    expect(await rejection(h.client())).toBe("authentication_required");
    expect(h.spawned).toHaveLength(0);
  });

  it("rejects an unknown token", async () => {
    expect(await rejection(h.client({ token: "forged" }))).toBe(
      "invalid_or_expired_token",
    );
  });

  it("rejects a token whose session has expired", async () => {
    expect(await rejection(h.client({ token: "expired-u1" }))).toBe(
      "invalid_or_expired_token",
    );
  });

  it("does not take a token from the URL query", async () => {
    const socket = connect(`${h.url}?token=good-u1`, {
      transports: ["websocket"],
      reconnection: false,
      forceNew: true,
      extraHeaders: { origin: FRONTEND },
    });
    h.clients.push(socket);
    expect(await rejection(socket)).toBe("authentication_required");
  });

  it("rejects a foreign browser origin even with a valid token", async () => {
    expect(
      await rejection(
        h.client({ token: "good-u1", origin: "https://evil.example" }),
      ),
    ).toBe("origin_not_allowed");
  });

  it("rejects a cookie session that arrives without an Origin", async () => {
    expect(
      await rejection(
        h.client({ origin: null, cookie: "roblox_ai_token=good-u1" }),
      ),
    ).toBe("origin_not_allowed");
  });

  it("accepts the httpOnly cookie from an allowed browser origin", async () => {
    const socket = h.client({ cookie: "roblox_ai_token=good-u1" });
    await connected(socket);
    expect(socket.connected).toBe(true);
  });

  it("sets the user on the socket only after validation succeeded", async () => {
    const socket = h.client({ token: "good-u1" });
    await connected(socket);
    const server = [...h.runtime.namespace.sockets.values()][0]!;
    expect(server.data.user.userId).toBe("u1");
    expect(server.data.user.expiresAt).toBeGreaterThan(h.clock.now);
  });

  it("admits nobody while the feature flag is off", async () => {
    for (const socket of h.clients) socket.close();
    h.runtime.shutdown();
    await new Promise<void>((resolve) => h.io.close(() => resolve()));
    rmSync(h.workspace, { recursive: true, force: true });
    h = await start({ enabled: false, disabledReason: "off" });
    expect(await rejection(h.client({ token: "good-u1" }))).toBe(
      "terminal_disabled",
    );
    expect(h.spawned).toHaveLength(0);
  });

  it("honours the optional user allow-list", async () => {
    for (const socket of h.clients) socket.close();
    h.runtime.shutdown();
    await new Promise<void>((resolve) => h.io.close(() => resolve()));
    rmSync(h.workspace, { recursive: true, force: true });
    h = await start({ allowedUserIds: new Set(["u2"]) });
    expect(await rejection(h.client({ token: "good-u1" }))).toBe(
      "access_denied",
    );
    await connected(h.client({ token: "good-u2" }));
  });
});

describe("project ownership", () => {
  it("refuses a project owned by someone else and spawns nothing", async () => {
    const socket = h.client({ token: "good-u1" });
    await connected(socket);
    const denied = await emitAck(socket, "terminal:open", {
      projectId: "proj-b",
    });
    expect(denied).toMatchObject({ ok: false, code: "access_denied" });
    const attach = await emitAck(socket, "terminal:attach", {
      projectId: "proj-b",
    });
    expect(attach).toMatchObject({ ok: false, code: "access_denied" });
    const input = await emitAck(socket, "terminal:input", {
      projectId: "proj-b",
      seq: 1,
      data: "x",
    });
    expect(input).toMatchObject({ ok: false, code: "access_denied" });
    expect(h.spawned).toHaveLength(0);
  });

  it("gives an identical answer for a missing and a foreign project", async () => {
    const socket = h.client({ token: "good-u1" });
    await connected(socket);
    const foreign = await emitAck(socket, "terminal:open", {
      projectId: "proj-b",
    });
    const missing = await emitAck(socket, "terminal:open", {
      projectId: "proj-nope",
    });
    expect(missing).toEqual(foreign);
  });

  it("rejects malformed project ids", async () => {
    const socket = h.client({ token: "good-u1" });
    await connected(socket);
    for (const projectId of ["../x", "a/b", "", 5, null, undefined]) {
      expect(
        await emitAck(socket, "terminal:open", { projectId }),
      ).toMatchObject({
        ok: false,
        code: "access_denied",
      });
    }
    expect(h.spawned).toHaveLength(0);
  });

  it("does not let user 2 reach user 1's running session", async () => {
    const one = h.client({ token: "good-u1" });
    const two = h.client({ token: "good-u2" });
    await Promise.all([connected(one), connected(two)]);
    expect(
      await emitAck(one, "terminal:open", { projectId: "proj-a" }),
    ).toMatchObject({ ok: true });
    expect(
      await emitAck(two, "terminal:attach", { projectId: "proj-a" }),
    ).toMatchObject({
      ok: false,
      code: "access_denied",
    });
    expect(
      await emitAck(two, "terminal:close", { projectId: "proj-a" }),
    ).toMatchObject({
      ok: false,
    });
    expect(h.spawned[0]!.pty.killed).toBe(false);
  });
});

describe("session flow and terminal:attach", () => {
  it("opens, streams output, accepts input and reports exit", async () => {
    const socket = h.client({ token: "good-u1" });
    await connected(socket);
    const opened = await emitAck(socket, "terminal:open", {
      projectId: "proj-a",
      cols: 100,
      rows: 30,
    });
    expect(opened).toMatchObject({
      ok: true,
      created: true,
      status: "running",
    });

    const output = nextEvent(socket, "terminal:output");
    h.spawned[0]!.pty.emit("hello from claude");
    expect(await output).toMatchObject({
      projectId: "proj-a",
      seq: 1,
      data: "hello from claude",
    });

    expect(
      await emitAck(socket, "terminal:input", {
        projectId: "proj-a",
        seq: 1,
        data: "hi\r",
      }),
    ).toMatchObject({
      ok: true,
      duplicate: false,
    });
    expect(h.spawned[0]!.pty.written).toEqual(["hi\r"]);

    const exit = nextEvent(socket, "terminal:exit");
    h.spawned[0]!.pty.exit(3);
    expect(await exit).toMatchObject({ projectId: "proj-a", exitCode: 3 });
  });

  it("attach without a running session never spawns", async () => {
    const socket = h.client({ token: "good-u1" });
    await connected(socket);
    expect(
      await emitAck(socket, "terminal:attach", { projectId: "proj-a" }),
    ).toMatchObject({
      ok: false,
      code: "no_session",
    });
    expect(h.spawned).toHaveLength(0);
  });

  it("reconnect resumes the same process, replays only unseen output and does not repeat input", async () => {
    const first = h.client({ token: "good-u1" });
    await connected(first);
    await emitAck(first, "terminal:open", { projectId: "proj-a" });
    const pty = h.spawned[0]!.pty;

    pty.emit("A");
    pty.emit("B");
    await tick();
    expect(
      await emitAck(first, "terminal:input", {
        projectId: "proj-a",
        seq: 1,
        data: "one",
      }),
    ).toMatchObject({ ok: true });
    expect(
      await emitAck(first, "terminal:input", {
        projectId: "proj-a",
        seq: 2,
        data: "two",
      }),
    ).toMatchObject({ ok: true });

    // connection drops while the process keeps producing output
    first.close();
    await tick();
    pty.emit("C");

    const second = h.client({ token: "good-u1" });
    await connected(second);
    const attached = await emitAck(second, "terminal:attach", {
      projectId: "proj-a",
      sinceOutputSeq: 2,
    });
    expect(attached).toMatchObject({
      ok: true,
      created: false,
      truncated: false,
      lastOutputSeq: 3,
      lastInputSeq: 2,
    });
    expect(attached.replay).toEqual([{ seq: 3, data: "C" }]);

    // the client re-sends the input it was not sure about, plus one new chunk
    expect(
      await emitAck(second, "terminal:input", {
        projectId: "proj-a",
        seq: 2,
        data: "two",
      }),
    ).toMatchObject({ ok: true, duplicate: true });
    expect(
      await emitAck(second, "terminal:input", {
        projectId: "proj-a",
        seq: 3,
        data: "three",
      }),
    ).toMatchObject({ ok: true, duplicate: false });

    expect(h.spawned).toHaveLength(1);
    expect(pty.killed).toBe(false);
    expect(pty.written).toEqual(["one", "two", "three"]);
  });

  it("open on a session that is already running attaches instead of spawning", async () => {
    const first = h.client({ token: "good-u1" });
    await connected(first);
    await emitAck(first, "terminal:open", { projectId: "proj-a" });
    first.close();
    await tick();

    const second = h.client({ token: "good-u1" });
    await connected(second);
    const again = await emitAck(second, "terminal:open", {
      projectId: "proj-a",
    });
    expect(again).toMatchObject({ ok: true, created: false });
    expect(h.spawned).toHaveLength(1);
  });

  it("a second tab takes over the session and the first is told", async () => {
    const first = h.client({ token: "good-u1" });
    const second = h.client({ token: "good-u1" });
    await Promise.all([connected(first), connected(second)]);
    await emitAck(first, "terminal:open", { projectId: "proj-a" });
    const detached = nextEvent(first, "terminal:detached");
    await emitAck(second, "terminal:attach", { projectId: "proj-a" });
    expect(await detached).toMatchObject({
      projectId: "proj-a",
      reason: "taken_over",
    });
    expect(h.spawned).toHaveLength(1);
  });

  it("close terminates the process", async () => {
    const socket = h.client({ token: "good-u1" });
    await connected(socket);
    await emitAck(socket, "terminal:open", { projectId: "proj-a" });
    expect(
      await emitAck(socket, "terminal:close", { projectId: "proj-a" }),
    ).toEqual({ ok: true });
    expect(h.spawned[0]!.pty.killed).toBe(true);
    expect(
      await emitAck(socket, "terminal:attach", { projectId: "proj-a" }),
    ).toMatchObject({ code: "no_session" });
  });

  it("reports a spawn failure without leaking details", async () => {
    for (const socket of h.clients) socket.close();
    h.runtime.shutdown();
    await new Promise<void>((resolve) => h.io.close(() => resolve()));
    rmSync(h.workspace, { recursive: true, force: true });
    h = await start({ maxSessions: 0 });
    const socket = h.client({ token: "good-u1" });
    await connected(socket);
    const result = await emitAck(socket, "terminal:open", {
      projectId: "proj-a",
    });
    expect(result).toMatchObject({ ok: false, code: "session_limit" });
    expect(JSON.stringify(result)).not.toContain(h.workspace);
  });
});

describe("session expiry while a terminal is open", () => {
  it("terminates the connection and detaches when the session expires", async () => {
    const socket = h.client({ token: "good-u1" });
    await connected(socket);
    await emitAck(socket, "terminal:open", { projectId: "proj-a" });

    const error = nextEvent(socket, "terminal:error");
    const closed = new Promise<void>((resolve) =>
      socket.once("disconnect", () => resolve()),
    );
    h.clock.now += 2 * HOUR; // past expiresAt
    expect(await error).toMatchObject({ code: "session_expired" });
    await closed;
    // the process is kept for the reconnect window but nobody can reach it
    expect(h.manager.hasLiveSession("u1", "proj-a")).toBe(true);
  });

  it("an event after expiry is refused and disconnects", async () => {
    const socket = h.client({ token: "good-u1" });
    await connected(socket);
    await emitAck(socket, "terminal:open", { projectId: "proj-a" });
    h.clock.now += 2 * HOUR;
    const response = await emitAck(socket, "terminal:input", {
      projectId: "proj-a",
      seq: 1,
      data: "rm -rf",
    });
    expect(response).toMatchObject({ ok: false, code: "session_expired" });
    expect(h.spawned[0]!.pty.written).toEqual([]);
  });

  it("a logged-out session is cut off by revalidation", async () => {
    const socket = h.client({ token: "good-u1" });
    await connected(socket);
    await emitAck(socket, "terminal:open", { projectId: "proj-a" });
    const error = nextEvent(socket, "terminal:error");
    h.sessions.delete("good-u1");
    expect(await error).toMatchObject({ code: "session_revoked" });
  });
});

describe("shutdown", () => {
  it("kills every process and disconnects terminal clients", async () => {
    const socket = h.client({ token: "good-u1" });
    await connected(socket);
    await emitAck(socket, "terminal:open", { projectId: "proj-a" });
    const closed = new Promise<void>((resolve) =>
      socket.once("disconnect", () => resolve()),
    );
    h.runtime.shutdown();
    await closed;
    expect(h.spawned[0]!.pty.killed).toBe(true);
  });
});

describe("Messages view (read-only transcript)", () => {
  const transcriptFile = (index = 0) => {
    const cwd = h.spawned[index]!.options.cwd;
    const dir = path.join(
      h.home,
      ".claude",
      "projects",
      encodeProjectDirName(cwd),
    );
    mkdirSync(dir, { recursive: true });
    return { cwd, file: path.join(dir, "session.jsonl") };
  };
  const record = (
    cwd: string,
    role: "user" | "assistant",
    text: string,
    id: string,
  ) =>
    JSON.stringify({
      type: role,
      uuid: id,
      cwd,
      message: {
        role,
        content: role === "user" ? text : [{ type: "text", text }],
      },
    });
  const waitFor = async (predicate: () => boolean, ms = 3000) => {
    const end = Date.now() + ms;
    while (!predicate() && Date.now() < end) await tick(50);
  };

  it("streams the session's own transcript to the attached owner only", async () => {
    const one = h.client({ token: "good-u1" });
    const two = h.client({ token: "good-u2" });
    await Promise.all([connected(one), connected(two)]);
    await emitAck(one, "terminal:open", { projectId: "proj-a" });
    await emitAck(two, "terminal:open", { projectId: "proj-b" });
    const seenOne: any[] = [];
    const seenTwo: any[] = [];
    one.on("terminal:transcript", (payload) => seenOne.push(payload));
    two.on("terminal:transcript", (payload) => seenTwo.push(payload));

    const { cwd, file } = transcriptFile(0); // only project A's directory
    writeFileSync(
      file,
      record(cwd, "user", "build a door", "e1") +
        "\n" +
        record(cwd, "assistant", "Done", "e2") +
        "\n",
    );
    await waitFor(() => seenOne.length >= 2);

    expect(
      seenOne.map((p) => [p.projectId, p.entry.seq, p.entry.role]),
    ).toEqual([
      ["proj-a", 1, "user"],
      ["proj-a", 2, "assistant"],
    ]);
    expect(seenOne[0].entry.blocks).toEqual([
      { type: "text", text: "build a door" },
    ]);
    expect(seenTwo).toHaveLength(0); // another user's session never receives it
  });

  it("a reconnect resumes the transcript without duplicates and without a second process", async () => {
    const first = h.client({ token: "good-u1" });
    await connected(first);
    await emitAck(first, "terminal:open", { projectId: "proj-a" });
    const received: any[] = [];
    first.on("terminal:transcript", (payload) => received.push(payload));
    const { cwd, file } = transcriptFile(0);
    writeFileSync(
      file,
      record(cwd, "user", "one", "t1") +
        "\n" +
        record(cwd, "assistant", "two", "t2") +
        "\n",
    );
    await waitFor(() => received.length >= 2);
    first.close();
    await tick(100);
    appendFileSync(file, record(cwd, "assistant", "three", "t3") + "\n");
    await tick(900); // produced while nobody is attached

    const second = h.client({ token: "good-u1" });
    await connected(second);
    const resumed = await emitAck(second, "terminal:attach", {
      projectId: "proj-a",
      sinceOutputSeq: 0,
      sinceTranscriptSeq: 2,
    });
    expect(resumed).toMatchObject({
      ok: true,
      created: false,
      lastTranscriptSeq: 3,
      transcriptTruncated: false,
    });
    expect(resumed.transcript.map((e: any) => e.seq)).toEqual([3]);

    const full = await emitAck(second, "terminal:attach", {
      projectId: "proj-a",
      sinceTranscriptSeq: 0,
    });
    expect(full.transcript.map((e: any) => e.seq)).toEqual([1, 2, 3]);
    expect(h.spawned).toHaveLength(1);
  });

  it("stops reading when the session ends", async () => {
    const socket = h.client({ token: "good-u1" });
    await connected(socket);
    await emitAck(socket, "terminal:open", { projectId: "proj-a" });
    const received: any[] = [];
    socket.on("terminal:transcript", (payload) => received.push(payload));
    const { cwd, file } = transcriptFile(0);
    writeFileSync(file, record(cwd, "user", "before", "s1") + "\n");
    await waitFor(() => received.length >= 1);
    await emitAck(socket, "terminal:close", { projectId: "proj-a" });
    appendFileSync(
      file,
      record(cwd, "assistant", "after the end", "s2") + "\n",
    );
    await tick(1200);
    expect(received).toHaveLength(1);
  });

  it("a transcript from a different working directory is never shown", async () => {
    const socket = h.client({ token: "good-u1" });
    await connected(socket);
    await emitAck(socket, "terminal:open", { projectId: "proj-a" });
    const received: any[] = [];
    socket.on("terminal:transcript", (payload) => received.push(payload));
    const { file } = transcriptFile(0);
    writeFileSync(
      file,
      record(path.join(h.home, "elsewhere"), "user", "not this session", "z1") +
        "\n",
    );
    await tick(1200);
    expect(received).toHaveLength(0);
  });

  it("flushes the last messages before the exit event when the process ends", async () => {
    const socket = h.client({ token: "good-u1" });
    await connected(socket);
    await emitAck(socket, "terminal:open", { projectId: "proj-a" });
    const order: string[] = [];
    socket.on("terminal:transcript", () => order.push("transcript"));
    socket.on("terminal:exit", () => order.push("exit"));
    const { cwd, file } = transcriptFile(0);
    writeFileSync(file, record(cwd, "assistant", "last words", "f1") + "\n");
    h.spawned[0]!.pty.exit(0); // exits before the next poll tick
    await waitFor(() => order.includes("exit"));
    expect(order).toEqual(["transcript", "exit"]);
  });
});
