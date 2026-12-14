import { runProcess, type ProcessRunResult } from "./processRunner";

export type ClaudeCodeReadiness =
  | { state: "ready"; version: string; authMethod: string }
  | { state: "unavailable"; reason: string }
  | { state: "unauthenticated"; version: string; reason: string };

export type CommandRunner = (
  command: string,
  args: readonly string[],
) => Promise<ProcessRunResult>;

const DETECT_TIMEOUT_MS = 20_000;

/**
 * Checks that the CLI exists, runs, and holds a login. The login is verified
 * with `auth status`; the CLI itself is never asked to generate anything here.
 */
export async function detectClaudeCode(
  bin: string,
  runner: CommandRunner = (command, args) =>
    runProcess({
      command,
      args,
      cwd: process.cwd(),
      env: process.env,
      timeoutMs: DETECT_TIMEOUT_MS,
    }),
): Promise<ClaudeCodeReadiness> {
  const version = await runner(bin, ["--version"]);
  if (version.spawnError || version.exitCode !== 0) {
    return {
      state: "unavailable",
      reason: version.spawnError
        ? `Claude Code CLI could not be started: ${version.spawnError}`
        : `Claude Code CLI exited with code ${String(version.exitCode)}.`,
    };
  }
  const versionText = version.stdout.trim().split(/\r?\n/)[0] ?? "";

  const auth = await runner(bin, ["auth", "status"]);
  if (auth.spawnError || auth.exitCode !== 0) {
    return {
      state: "unauthenticated",
      version: versionText,
      reason:
        "Claude Code auth status could not be read. Run `claude` once to log in.",
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(auth.stdout);
  } catch {
    return {
      state: "unauthenticated",
      version: versionText,
      reason: "Claude Code auth status returned unreadable output.",
    };
  }
  const record = (parsed ?? {}) as Record<string, unknown>;
  if (record.loggedIn !== true) {
    return {
      state: "unauthenticated",
      version: versionText,
      reason: "Claude Code is not logged in. Run `claude` once to log in.",
    };
  }
  return {
    state: "ready",
    version: versionText,
    authMethod:
      typeof record.authMethod === "string" ? record.authMethod : "unknown",
  };
}
