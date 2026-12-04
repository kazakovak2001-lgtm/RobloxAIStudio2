/**
 * Claude Code terminal configuration.
 *
 * The terminal is OFF by default. Nothing here reads a secret; the only things
 * configured are where Claude Code may work and how many sessions may exist.
 * A working directory restriction is NOT a sandbox: Claude Code keeps its own
 * interactive permission prompts and this module never passes a flag that
 * would weaken them (see `assertSafeSpawnArgs`).
 */

import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";

export interface TerminalConfig {
  enabled: boolean;
  /** Absolute directory under which one sub-directory per project is created. */
  workspaceRoot: string | null;
  /** Resolved absolute path of the Claude Code executable, or null. */
  command: string | null;
  maxSessions: number;
  /** Kill a session that received no input for this long. */
  idleMs: number;
  /** Keep a session with no attached client alive this long (reconnect window). */
  detachGraceMs: number;
  /** Optional allow-list on top of project ownership. */
  allowedUserIds: ReadonlySet<string> | null;
  /** Why the terminal cannot start although it was requested, if so. */
  disabledReason: string | null;
}

const DEFAULTS = {
  maxSessions: 4,
  idleMs: 2 * 60 * 60 * 1000,
  detachGraceMs: 15 * 60 * 1000,
};

function positiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/** Resolve a command name against PATH without invoking a shell. */
export function resolveCommand(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (path.isAbsolute(command)) {
    return isExecutableFile(command) ? command : null;
  }
  if (/[\\/]/.test(command)) return null;
  const pathValue = env.PATH ?? env.Path ?? "";
  const extensions =
    platform === "win32"
      ? ["", ...(env.PATHEXT ?? ".EXE;.CMD").split(";").filter(Boolean)]
      : [""];
  for (const dir of pathValue.split(path.delimiter).filter(Boolean)) {
    for (const ext of extensions) {
      const candidate = path.join(dir, command + ext);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

export function readTerminalConfig(
  env: NodeJS.ProcessEnv = process.env,
): TerminalConfig {
  const base = {
    maxSessions: positiveInt(
      env.CLAUDE_TERMINAL_MAX_SESSIONS,
      DEFAULTS.maxSessions,
    ),
    idleMs: positiveInt(env.CLAUDE_TERMINAL_IDLE_MS, DEFAULTS.idleMs),
    detachGraceMs: positiveInt(
      env.CLAUDE_TERMINAL_DETACH_GRACE_MS,
      DEFAULTS.detachGraceMs,
    ),
    allowedUserIds: env.CLAUDE_TERMINAL_ALLOWED_USER_IDS
      ? new Set(
          env.CLAUDE_TERMINAL_ALLOWED_USER_IDS.split(",")
            .map((id) => id.trim())
            .filter(Boolean),
        )
      : null,
  };

  if (env.CLAUDE_TERMINAL_ENABLED !== "true") {
    return {
      ...base,
      enabled: false,
      workspaceRoot: null,
      command: null,
      disabledReason: "CLAUDE_TERMINAL_ENABLED is not 'true'",
    };
  }

  const root = env.CLAUDE_TERMINAL_WORKSPACE_ROOT?.trim();
  if (!root || !path.isAbsolute(root)) {
    return {
      ...base,
      enabled: false,
      workspaceRoot: null,
      command: null,
      disabledReason:
        "CLAUDE_TERMINAL_WORKSPACE_ROOT must be set to an absolute path",
    };
  }
  try {
    if (!statSync(root).isDirectory()) throw new Error("not a directory");
  } catch {
    return {
      ...base,
      enabled: false,
      workspaceRoot: null,
      command: null,
      disabledReason: "CLAUDE_TERMINAL_WORKSPACE_ROOT does not exist",
    };
  }

  const command = resolveCommand(
    env.CLAUDE_TERMINAL_COMMAND?.trim() || "claude",
    env,
  );
  if (!command) {
    return {
      ...base,
      enabled: false,
      workspaceRoot: root,
      command: null,
      disabledReason: "Claude Code executable was not found",
    };
  }

  return {
    ...base,
    enabled: true,
    workspaceRoot: root,
    command,
    disabledReason: null,
  };
}

/**
 * Arguments are fixed and empty: the user drives the interactive session.
 * This guard exists so a future edit cannot quietly add an auto-approval
 * switch; it is asserted both at spawn time and in the tests.
 */
const FORBIDDEN_ARG_PATTERNS: readonly RegExp[] = [
  /^--dangerously-skip-permissions$/i,
  /^--permission-mode(=|$)/i,
  /^--allowed-?tools?(=|$)/i,
  /^--disallowed-?tools?(=|$)/i,
  /^--(print|output-format|input-format)(=|$)/i,
  /^-p$/i,
  /^--settings(=|$)/i,
  /^--mcp-config(=|$)/i,
  /^--add-dir(=|$)/i,
];

export class UnsafeSpawnArgsError extends Error {
  constructor(arg: string) {
    super(`Refusing to spawn Claude Code with argument "${arg}"`);
    this.name = "UnsafeSpawnArgsError";
  }
}

export function assertSafeSpawnArgs(args: readonly string[]): void {
  for (const arg of args) {
    if (FORBIDDEN_ARG_PATTERNS.some((pattern) => pattern.test(arg))) {
      throw new UnsafeSpawnArgsError(arg);
    }
  }
}

/** The only arguments the terminal ever passes to Claude Code. */
export const CLAUDE_SPAWN_ARGS: readonly string[] = Object.freeze([]);

/**
 * Environment handed to the child. Allow-list only: backend secrets such as
 * DATABASE_URL, API keys, JWT secrets or ANTHROPIC_API_KEY are never copied, so
 * Claude Code uses the local user's own `claude` login from their profile.
 */
const ENV_ALLOW_LIST: readonly string[] = [
  "CLAUDE_CONFIG_DIR",
  "PATH",
  "PATHEXT",
  "SystemRoot",
  "SYSTEMROOT",
  "SystemDrive",
  "windir",
  "ComSpec",
  "COMSPEC",
  "USERPROFILE",
  "HOME",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "ProgramData",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "ProgramW6432",
  "TEMP",
  "TMP",
  "USERNAME",
  "USER",
  "LANG",
  "LC_ALL",
  "OS",
  "PROCESSOR_ARCHITECTURE",
  "NUMBER_OF_PROCESSORS",
];

export function buildChildEnv(
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of ENV_ALLOW_LIST) {
    const value = source[key];
    if (typeof value === "string") env[key] = value;
  }
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  return env;
}

/**
 * Where the spawned Claude Code keeps its config and transcripts. It is derived
 * from the same environment the child receives (`buildChildEnv`), so the
 * transcript reader and the process always agree.
 */
export function resolveClaudeConfigDir(
  childEnv: Record<string, string>,
): string | null {
  const explicit = childEnv.CLAUDE_CONFIG_DIR?.trim();
  if (explicit && path.isAbsolute(explicit)) return explicit;
  const home = (childEnv.USERPROFILE || childEnv.HOME || "").trim();
  return home && path.isAbsolute(home) ? path.join(home, ".claude") : null;
}
