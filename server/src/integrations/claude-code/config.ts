import path from "node:path";

/**
 * Local-development configuration for the Claude Code generation engine.
 * The engine is disabled unless CLAUDE_CODE_ENABLED is exactly "true".
 * No value here is a credential; authentication stays with the Claude Code
 * CLI login. Cloud API key variables are never forwarded to the child process.
 */
export interface ClaudeCodeConfig {
  enabled: boolean;
  /** Executable name or absolute path of the Claude Code CLI. */
  bin: string;
  /** Model alias passed to --model. "auto" is not accepted by the CLI. */
  model: string;
  /** Absolute root under which every project gets its own directory. */
  projectsRoot: string;
  /** Hard wall-clock limit for one generation task. */
  timeoutMs: number;
}

export const DEFAULT_CLAUDE_CODE_MODEL = "sonnet";
export const DEFAULT_CLAUDE_CODE_TIMEOUT_MS = 30 * 60 * 1000;
export const MAX_CLAUDE_CODE_TIMEOUT_MS = 2 * 60 * 60 * 1000;

export function readClaudeCodeConfig(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd(),
): ClaudeCodeConfig {
  const timeoutRaw = env.CLAUDE_CODE_TIMEOUT_MS?.trim();
  const parsedTimeout = timeoutRaw ? Number(timeoutRaw) : NaN;
  const timeoutMs =
    Number.isInteger(parsedTimeout) && parsedTimeout > 0
      ? Math.min(parsedTimeout, MAX_CLAUDE_CODE_TIMEOUT_MS)
      : DEFAULT_CLAUDE_CODE_TIMEOUT_MS;

  const root = env.CLAUDE_CODE_PROJECTS_ROOT?.trim();
  return {
    enabled: env.CLAUDE_CODE_ENABLED === "true",
    bin: env.CLAUDE_CODE_BIN?.trim() || "claude",
    model: env.CLAUDE_CODE_MODEL?.trim() || DEFAULT_CLAUDE_CODE_MODEL,
    projectsRoot: path.resolve(
      cwd,
      root && root.length > 0 ? root : "generated-projects",
    ),
    timeoutMs,
  };
}

/**
 * Environment for the child process. Only what the CLI needs to locate its
 * login store and run is copied. API key variables are dropped so they cannot
 * silently override the subscription login.
 */
const CHILD_ENV_ALLOWLIST = [
  "PATH",
  "Path",
  "PATHEXT",
  "SYSTEMROOT",
  "SystemRoot",
  "COMSPEC",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "HOME",
  "HOMEDRIVE",
  "HOMEPATH",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
] as const;

export function buildChildEnvironment(
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of CHILD_ENV_ALLOWLIST) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}
