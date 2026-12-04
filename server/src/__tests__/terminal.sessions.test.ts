/**
 * Claude Code terminal: session manager, spawn safety and working directory.
 * A fake pty stands in for the process; the real pty is covered by the
 * separate integration smoke in terminal.pty.integration.test.ts.
 */

import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PtySessionManager,
  TerminalOpenError,
  type SessionSubscriber,
} from "../terminal/PtySessionManager";
import type {
  PtyFactory,
  PtyHandle,
  PtySpawnOptions,
} from "../terminal/ptyTypes";
import {
  assertSafeSpawnArgs,
  buildChildEnv,
  CLAUDE_SPAWN_ARGS,
  readTerminalConfig,
  UnsafeSpawnArgsError,
  type TerminalConfig,
} from "../terminal/terminalConfig";
import {
  isValidProjectId,
  resolveProjectWorkspace,
} from "../terminal/workspacePath";

class FakePty implements PtyHandle {
  pid = 4242;
  written: string[] = [];
  killed = false;
  killCalls = 0;
  throwOnKill = false;
  size = { cols: 0, rows: 0 };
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
  resize(cols: number, rows: number) {
    this.size = { cols, rows };
  }
  kill() {
    this.killCalls += 1;
    if (this.throwOnKill) throw new Error("pty refused to die");
    this.killed = true;
  }
  emit(data: string) {
    for (const l of this.dataListeners) l(data);
  }
  exit(exitCode: number) {
    for (const l of this.exitListeners) l({ exitCode });
  }
}

let root: string;
const spawned: Array<{ pty: FakePty; options: PtySpawnOptions }> = [];
const factory: PtyFactory = async (options) => {
  const pty = new FakePty();
  spawned.push({ pty, options });
  return pty;
};

const subscriber = (): SessionSubscriber & {
  out: Array<{ seq: number; data: string }>;
  exits: number[];
  detached: string[];
} => {
  const s = {
    out: [] as Array<{ seq: number; data: string }>,
    exits: [] as number[],
    detached: [] as string[],
    onOutput: (c: { seq: number; data: string }) => void s.out.push(c),
    onExit: (e: { exitCode: number }) => void s.exits.push(e.exitCode),
    onDetached: (r: string) => void s.detached.push(r),
  };
  return s;
};

const configFor = (
  overrides: Partial<TerminalConfig> = {},
): TerminalConfig => ({
  enabled: true,
  workspaceRoot: root,
  command: path.join(root, "claude.exe"),
  maxSessions: 2,
  idleMs: 60_000,
  detachGraceMs: 60_000,
  allowedUserIds: null,
  disabledReason: null,
  ...overrides,
});

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "terminal-test-"));
  spawned.length = 0;
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("spawn safety", () => {
  it("never passes permission-weakening arguments", () => {
    expect(CLAUDE_SPAWN_ARGS).toEqual([]);
    for (const bad of [
      "--dangerously-skip-permissions",
      "--permission-mode",
      "--permission-mode=bypassPermissions",
      "--allowedTools",
      "--allowed-tools=Bash",
      "-p",
      "--add-dir",
    ]) {
      expect(() => assertSafeSpawnArgs([bad])).toThrow(UnsafeSpawnArgsError);
    }
  });

  it("spawns with the fixed empty args and the project directory", async () => {
    const manager = new PtySessionManager(configFor(), factory);
    await manager.open("u1", "proj-1", subscriber(), {});
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.options.args).toEqual([]);
    expect(
      spawned[0]!.options.cwd.startsWith(root) ||
        spawned[0]!.options.cwd.toLowerCase().includes("terminal-test-"),
    ).toBe(true);
    manager.shutdown();
  });

  it("does not hand backend secrets to the child process", async () => {
    const env = {
      PATH: "/bin",
      USERPROFILE: "C:/Users/test",
      DATABASE_URL: "postgres://secret",
      ANTHROPIC_API_KEY: "sk-ant-secret",
      OPENAI_API_KEY: "sk-secret",
      JWT_SECRET: "jwt",
    } as NodeJS.ProcessEnv;
    const child = buildChildEnv(env);
    expect(child.PATH).toBe("/bin");
    expect(child.USERPROFILE).toBe("C:/Users/test");
    expect(child.TERM).toBe("xterm-256color");
    expect(JSON.stringify(child)).not.toMatch(/secret|sk-ant|postgres:|jwt/i);
    expect(Object.keys(child)).not.toContain("DATABASE_URL");
  });

  it("is disabled unless explicitly enabled and fully configured", () => {
    expect(readTerminalConfig({}).enabled).toBe(false);
    expect(
      readTerminalConfig({ CLAUDE_TERMINAL_ENABLED: "true" }).enabled,
    ).toBe(false);
    expect(
      readTerminalConfig({
        CLAUDE_TERMINAL_ENABLED: "true",
        CLAUDE_TERMINAL_WORKSPACE_ROOT: "relative/path",
      }).disabledReason,
    ).toMatch(/absolute/);
    expect(
      readTerminalConfig({
        CLAUDE_TERMINAL_ENABLED: "true",
        CLAUDE_TERMINAL_WORKSPACE_ROOT: root,
        CLAUDE_TERMINAL_COMMAND: "definitely-not-a-real-binary",
        PATH: root,
      }).disabledReason,
    ).toMatch(/not found/);
  });

  it("refuses to spawn when the terminal is disabled", async () => {
    const manager = new PtySessionManager(
      configFor({ enabled: false }),
      factory,
    );
    await expect(
      manager.open("u1", "proj-1", subscriber(), {}),
    ).rejects.toMatchObject({
      code: "terminal_disabled",
    });
    expect(spawned).toHaveLength(0);
  });
});

describe("working directory guard", () => {
  it("accepts only plain project ids", () => {
    for (const bad of [
      "",
      "..",
      "../x",
      "a/b",
      "a\\b",
      "C:\\x",
      "a b",
      "x".repeat(200),
      5,
      null,
    ]) {
      expect(isValidProjectId(bad)).toBe(false);
    }
    expect(isValidProjectId("proj-302efa08-9")).toBe(true);
  });

  it("creates the directory inside the root", () => {
    const result = resolveProjectWorkspace(root, "proj-1");
    expect(result.ok).toBe(true);
  });

  it("rejects traversal-shaped ids before touching the disk", () => {
    expect(resolveProjectWorkspace(root, "../outside")).toEqual({
      ok: false,
      code: "invalid_project_id",
    });
  });

  it("refuses a project slot that is a link leading outside the root", () => {
    const outside = mkdtempSync(path.join(tmpdir(), "terminal-outside-"));
    try {
      writeFileSync(path.join(outside, "secret.txt"), "x");
      try {
        symlinkSync(outside, path.join(root, "evil"), "junction");
      } catch {
        return; // link creation unavailable on this machine
      }
      expect(resolveProjectWorkspace(root, "evil")).toEqual({
        ok: false,
        code: "workspace_escape",
      });
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("refuses a project slot that is a regular file", () => {
    writeFileSync(path.join(root, "afile"), "x");
    expect(resolveProjectWorkspace(root, "afile")).toMatchObject({ ok: false });
  });

  it("fails when the root does not exist", () => {
    expect(resolveProjectWorkspace(path.join(root, "nope"), "p")).toEqual({
      ok: false,
      code: "workspace_unavailable",
    });
    mkdirSync(path.join(root, "ok"));
  });
});

describe("one process per session", () => {
  it("open on a running session attaches and never spawns a second process", async () => {
    const manager = new PtySessionManager(configFor(), factory);
    const first = await manager.open("u1", "proj-1", subscriber(), {});
    const second = await manager.open("u1", "proj-1", subscriber(), {});
    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.sessionId).toBe(first.sessionId);
    expect(spawned).toHaveLength(1);
    manager.shutdown();
  });

  it("concurrent opens share a single spawn", async () => {
    const manager = new PtySessionManager(configFor(), factory);
    await Promise.all([
      manager.open("u1", "proj-1", subscriber(), {}),
      manager.open("u1", "proj-1", subscriber(), {}),
      manager.open("u1", "proj-1", subscriber(), {}),
    ]);
    expect(spawned).toHaveLength(1);
    manager.shutdown();
  });

  it("keeps sessions of different users and projects separate", async () => {
    const manager = new PtySessionManager(
      configFor({ maxSessions: 5 }),
      factory,
    );
    await manager.open("u1", "proj-1", subscriber(), {});
    await manager.open("u2", "proj-1", subscriber(), {});
    await manager.open("u1", "proj-2", subscriber(), {});
    expect(spawned).toHaveLength(3);
    expect(spawned[0]!.options.cwd).toBe(spawned[1]!.options.cwd); // same project dir, distinct process
    manager.shutdown();
  });

  it("enforces the session limit", async () => {
    const manager = new PtySessionManager(
      configFor({ maxSessions: 1 }),
      factory,
    );
    await manager.open("u1", "proj-1", subscriber(), {});
    await expect(
      manager.open("u2", "proj-2", subscriber(), {}),
    ).rejects.toMatchObject({
      code: "session_limit",
    });
    manager.shutdown();
  });

  it("a new attach takes the session over from the previous subscriber", async () => {
    const manager = new PtySessionManager(configFor(), factory);
    const a = subscriber();
    const b = subscriber();
    await manager.open("u1", "proj-1", a, {});
    manager.attach("u1", "proj-1", b);
    expect(a.detached).toEqual(["taken_over"]);
    spawned[0]!.pty.emit("hello");
    expect(a.out).toHaveLength(0);
    expect(b.out).toHaveLength(1);
    manager.shutdown();
  });

  it("attach returns null when nothing is running", () => {
    const manager = new PtySessionManager(configFor(), factory);
    expect(manager.attach("u1", "proj-1", subscriber())).toBeNull();
  });

  it("a finished session is replaced by a new process on the next open", async () => {
    const manager = new PtySessionManager(configFor(), factory);
    const sub = subscriber();
    await manager.open("u1", "proj-1", sub, {});
    spawned[0]!.pty.exit(0);
    expect(sub.exits).toEqual([0]);
    const again = await manager.open("u1", "proj-1", subscriber(), {});
    expect(again.created).toBe(true);
    expect(spawned).toHaveLength(2);
    manager.shutdown();
  });
});

describe("input is applied exactly once", () => {
  it("writes in order, acknowledges duplicates without re-writing, rejects gaps", async () => {
    const manager = new PtySessionManager(configFor(), factory);
    await manager.open("u1", "proj-1", subscriber(), {});
    const pty = spawned[0]!.pty;

    expect(manager.write("u1", "proj-1", 1, "a")).toEqual({
      ok: true,
      duplicate: false,
      lastInputSeq: 1,
    });
    expect(manager.write("u1", "proj-1", 2, "b")).toMatchObject({
      ok: true,
      duplicate: false,
    });
    // resend after a reconnect
    expect(manager.write("u1", "proj-1", 1, "a")).toEqual({
      ok: true,
      duplicate: true,
      lastInputSeq: 2,
    });
    expect(manager.write("u1", "proj-1", 2, "b")).toMatchObject({
      duplicate: true,
    });
    // gap
    expect(manager.write("u1", "proj-1", 5, "x")).toEqual({
      ok: false,
      code: "input_out_of_order",
      expected: 3,
    });
    expect(pty.written).toEqual(["a", "b"]);
    manager.shutdown();
  });

  it("rejects invalid, oversized and foreign-session input", async () => {
    const manager = new PtySessionManager(configFor(), factory);
    await manager.open("u1", "proj-1", subscriber(), {});
    expect(manager.write("u1", "proj-1", 0, "a")).toMatchObject({
      ok: false,
      code: "invalid_input",
    });
    expect(manager.write("u1", "proj-1", 1, 5)).toMatchObject({
      ok: false,
      code: "invalid_input",
    });
    expect(manager.write("u1", "proj-1", 1, "x".repeat(20_000))).toMatchObject({
      ok: false,
      code: "input_too_large",
    });
    expect(manager.write("u2", "proj-1", 1, "a")).toMatchObject({
      ok: false,
      code: "no_session",
    });
    expect(spawned[0]!.pty.written).toEqual([]);
    manager.shutdown();
  });
});

describe("output replay (terminal:attach resume)", () => {
  it("replays only chunks after the last sequence the client rendered", async () => {
    const manager = new PtySessionManager(configFor(), factory);
    const first = subscriber();
    await manager.open("u1", "proj-1", first, {});
    const pty = spawned[0]!.pty;
    pty.emit("one");
    pty.emit("two");
    pty.emit("three");
    expect(first.out.map((c) => c.seq)).toEqual([1, 2, 3]);

    manager.detach("u1", "proj-1", first);
    pty.emit("four"); // produced while nobody is attached

    const snapshot = manager.attach("u1", "proj-1", subscriber(), 2)!;
    expect(snapshot.replay.map((c) => [c.seq, c.data])).toEqual([
      [3, "three"],
      [4, "four"],
    ]);
    expect(snapshot.truncated).toBe(false);
    expect(snapshot.lastOutputSeq).toBe(4);
    expect(spawned).toHaveLength(1);
    manager.shutdown();
  });

  it("reports the last input sequence so a reloaded page continues, not restarts", async () => {
    const manager = new PtySessionManager(configFor(), factory);
    await manager.open("u1", "proj-1", subscriber(), {});
    manager.write("u1", "proj-1", 1, "a");
    manager.write("u1", "proj-1", 2, "b");
    const snapshot = manager.attach("u1", "proj-1", subscriber(), 0)!;
    expect(snapshot.lastInputSeq).toBe(2);
    manager.shutdown();
  });

  it("flags truncation when the ring buffer dropped what the client still needs", async () => {
    const manager = new PtySessionManager(configFor(), factory);
    await manager.open("u1", "proj-1", subscriber(), {});
    const pty = spawned[0]!.pty;
    const big = "x".repeat(100_000);
    for (let i = 0; i < 5; i += 1) pty.emit(big);
    const snapshot = manager.attach("u1", "proj-1", subscriber(), 1)!;
    expect(snapshot.truncated).toBe(true);
    expect(snapshot.replay[0]!.seq).toBeGreaterThan(2);
    manager.shutdown();
  });
});

describe("lifecycle and cleanup", () => {
  it("kills the process when the client does not come back within the grace period", async () => {
    vi.useFakeTimers();
    try {
      const manager = new PtySessionManager(
        configFor({ detachGraceMs: 1000 }),
        factory,
      );
      const sub = subscriber();
      await manager.open("u1", "proj-1", sub, {});
      manager.detach("u1", "proj-1", sub);
      await vi.advanceTimersByTimeAsync(999);
      expect(spawned[0]!.pty.killed).toBe(false);
      await vi.advanceTimersByTimeAsync(2);
      expect(spawned[0]!.pty.killed).toBe(true);
      expect(manager.hasLiveSession("u1", "proj-1")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reattaching inside the grace period keeps the same process", async () => {
    vi.useFakeTimers();
    try {
      const manager = new PtySessionManager(
        configFor({ detachGraceMs: 1000 }),
        factory,
      );
      const sub = subscriber();
      await manager.open("u1", "proj-1", sub, {});
      manager.detach("u1", "proj-1", sub);
      await vi.advanceTimersByTimeAsync(500);
      manager.attach("u1", "proj-1", subscriber());
      await vi.advanceTimersByTimeAsync(5000);
      expect(spawned[0]!.pty.killed).toBe(false);
      expect(spawned).toHaveLength(1);
      manager.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });

  it("kills an idle session", async () => {
    vi.useFakeTimers();
    try {
      const manager = new PtySessionManager(
        configFor({ idleMs: 1000 }),
        factory,
      );
      await manager.open("u1", "proj-1", subscriber(), {});
      await vi.advanceTimersByTimeAsync(1100);
      expect(spawned[0]!.pty.killed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("close and shutdown terminate every process", async () => {
    const manager = new PtySessionManager(
      configFor({ maxSessions: 5 }),
      factory,
    );
    await manager.open("u1", "proj-1", subscriber(), {});
    await manager.open("u1", "proj-2", subscriber(), {});
    expect(manager.close("u1", "proj-1")).toBe(true);
    expect(spawned[0]!.pty.killed).toBe(true);
    manager.shutdown();
    expect(spawned[1]!.pty.killed).toBe(true);
    expect(manager.liveSessionCount).toBe(0);
  });

  it("surfaces a spawn failure as a typed error without leaving a session", async () => {
    const manager = new PtySessionManager(configFor(), async () => {
      throw new Error("boom with /secret/path");
    });
    const error = await manager
      .open("u1", "proj-1", subscriber(), {})
      .catch((e) => e);
    expect(error).toBeInstanceOf(TerminalOpenError);
    expect(error.code).toBe("spawn_failed");
    expect(error.message).not.toMatch(/secret/);
    expect(manager.hasLiveSession("u1", "proj-1")).toBe(false);
  });

  it("clamps absurd terminal sizes", async () => {
    const manager = new PtySessionManager(configFor(), factory);
    await manager.open("u1", "proj-1", subscriber(), { cols: 99999, rows: -3 });
    expect(spawned[0]!.options.cols).toBe(500);
    expect(spawned[0]!.options.rows).toBe(5);
    manager.shutdown();
  });
});

describe("termination never escapes (regression: pty.kill() crashed the backend)", () => {
  const failingFactory: PtyFactory = async (options) => {
    const pty = new FakePty();
    pty.throwOnKill = true;
    spawned.push({ pty, options });
    return pty;
  };
  const throwing = (): SessionSubscriber => ({
    onOutput: () => {
      throw new Error("socket gone");
    },
    onExit: () => {
      throw new Error("socket gone");
    },
    onDetached: () => {
      throw new Error("socket gone");
    },
  });

  it("close completes and removes the session even if kill throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const manager = new PtySessionManager(configFor(), failingFactory);
    await manager.open("u1", "proj-1", subscriber(), {});
    expect(() => manager.close("u1", "proj-1")).not.toThrow();
    expect(spawned[0]!.pty.killCalls).toBe(1);
    expect(manager.hasLiveSession("u1", "proj-1")).toBe(false);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("pty kill failed"),
    );
    // the warning carries no terminal content or paths
    expect(String(warn.mock.calls[0]![0])).not.toMatch(/proj-1|terminal-test/);
    warn.mockRestore();
    manager.shutdown();
  });

  it("idle timeout completes even if kill and the client both throw", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const manager = new PtySessionManager(
        configFor({ idleMs: 1000 }),
        failingFactory,
      );
      await manager.open("u1", "proj-1", throwing(), {});
      await expect(vi.advanceTimersByTimeAsync(1100)).resolves.not.toThrow();
      expect(spawned[0]!.pty.killCalls).toBe(1);
      expect(manager.hasLiveSession("u1", "proj-1")).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("grace timeout completes even if kill throws", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const manager = new PtySessionManager(
        configFor({ detachGraceMs: 1000 }),
        failingFactory,
      );
      const sub = subscriber();
      await manager.open("u1", "proj-1", sub, {});
      manager.detach("u1", "proj-1", sub);
      await expect(vi.advanceTimersByTimeAsync(1100)).resolves.not.toThrow();
      expect(spawned[0]!.pty.killCalls).toBe(1);
      expect(manager.hasLiveSession("u1", "proj-1")).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("shutdown kills every session and leaves no timers, even when some fail", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      let n = 0;
      const mixed: PtyFactory = async (options) => {
        const pty = new FakePty();
        pty.throwOnKill = n++ === 0; // the first one refuses to die
        spawned.push({ pty, options });
        return pty;
      };
      const manager = new PtySessionManager(
        configFor({ maxSessions: 5 }),
        mixed,
      );
      await manager.open("u1", "proj-1", throwing(), {});
      await manager.open("u1", "proj-2", subscriber(), {});
      await manager.open("u2", "proj-3", subscriber(), {});
      expect(() => manager.shutdown()).not.toThrow();
      expect(spawned.map((entry) => entry.pty.killCalls)).toEqual([1, 1, 1]);
      expect(spawned[1]!.pty.killed && spawned[2]!.pty.killed).toBe(true);
      expect(manager.liveSessionCount).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it("a client that throws never breaks the pty data and exit callbacks", async () => {
    const manager = new PtySessionManager(configFor(), factory);
    await manager.open("u1", "proj-1", throwing(), {});
    const pty = spawned[0]!.pty;
    expect(() => pty.emit("output")).not.toThrow();
    expect(() => pty.exit(1)).not.toThrow();
    manager.shutdown();
  });

  it("close leaves no timers behind for a normally ending session", async () => {
    vi.useFakeTimers();
    try {
      const manager = new PtySessionManager(configFor(), factory);
      await manager.open("u1", "proj-1", subscriber(), {});
      expect(vi.getTimerCount()).toBeGreaterThan(0); // the idle timer
      manager.close("u1", "proj-1");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a session whose process exited on its own leaves no timers after disposal", async () => {
    vi.useFakeTimers();
    try {
      const manager = new PtySessionManager(
        configFor({ detachGraceMs: 500 }),
        factory,
      );
      await manager.open("u1", "proj-1", subscriber(), {});
      spawned[0]!.pty.exit(0);
      await vi.advanceTimersByTimeAsync(600);
      expect(vi.getTimerCount()).toBe(0);
      expect(manager.attach("u1", "proj-1", subscriber())).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
