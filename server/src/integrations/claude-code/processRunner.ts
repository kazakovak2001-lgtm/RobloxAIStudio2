import { spawn, spawnSync, type ChildProcess } from "node:child_process";

/** Upper bound for captured stdout/stderr per process (keeps memory bounded). */
export const PROCESS_OUTPUT_LIMIT_BYTES = 4 * 1024 * 1024;

export interface ProcessRunRequest {
  command: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  /** Aborting this signal terminates the process tree and resolves as cancelled. */
  signal?: AbortSignal;
  onStdoutLine?: (line: string) => void;
  onStderrLine?: (line: string) => void;
  /** Called once the child has spawned, so the caller can record its pid. */
  onSpawn?: (pid: number | undefined) => void;
}

export interface ProcessRunResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  cancelled: boolean;
  stdout: string;
  stderr: string;
  /** Set when the process could not be started at all (e.g. binary missing). */
  spawnError?: string;
}

/** Kills a process and its children. Windows needs taskkill to reach the tree. */
export function killProcessTree(pid: number | undefined): void {
  if (pid === undefined) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // Already exited.
    }
  }
}

/**
 * Runs a child process without a shell. Arguments are passed as an array, so
 * no shell metacharacter in a prompt or path can change the command.
 */
export function runProcess(
  request: ProcessRunRequest,
): Promise<ProcessRunResult> {
  return new Promise((resolve) => {
    let child: ChildProcess;
    try {
      child = spawn(request.command, [...request.args], {
        cwd: request.cwd,
        env: request.env,
        shell: false,
        windowsHide: true,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({
        exitCode: null,
        signal: null,
        timedOut: false,
        cancelled: false,
        stdout: "",
        stderr: "",
        spawnError: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    request.onSpawn?.(child.pid);

    let stdout = "";
    let stderr = "";
    let stdoutBuffer = "";
    let stderrBuffer = "";
    let timedOut = false;
    let cancelled = false;
    let settled = false;

    const finish = (result: ProcessRunResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onAbort);
      resolve(result);
    };

    const kill = (): void => killProcessTree(child.pid);

    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, request.timeoutMs);

    const onAbort = (): void => {
      cancelled = true;
      kill();
    };
    if (request.signal?.aborted) {
      onAbort();
    } else {
      request.signal?.addEventListener("abort", onAbort, { once: true });
    }

    const collect = (chunk: Buffer, target: "stdout" | "stderr"): void => {
      const text = chunk.toString("utf8");
      if (target === "stdout") {
        if (stdout.length < PROCESS_OUTPUT_LIMIT_BYTES) stdout += text;
        stdoutBuffer = emitLines(stdoutBuffer + text, request.onStdoutLine);
      } else {
        if (stderr.length < PROCESS_OUTPUT_LIMIT_BYTES) stderr += text;
        stderrBuffer = emitLines(stderrBuffer + text, request.onStderrLine);
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => collect(chunk, "stdout"));
    child.stderr?.on("data", (chunk: Buffer) => collect(chunk, "stderr"));

    child.on("error", (error) => {
      finish({
        exitCode: null,
        signal: null,
        timedOut,
        cancelled,
        stdout,
        stderr,
        spawnError: error.message,
      });
    });

    child.on("close", (exitCode, signal) => {
      if (stdoutBuffer) request.onStdoutLine?.(stdoutBuffer);
      if (stderrBuffer) request.onStderrLine?.(stderrBuffer);
      finish({ exitCode, signal, timedOut, cancelled, stdout, stderr });
    });
  });
}

/** Emits every complete line and returns the trailing partial line. */
function emitLines(buffer: string, onLine?: (line: string) => void): string {
  const parts = buffer.split(/\r?\n/);
  const rest = parts.pop() ?? "";
  if (onLine) {
    for (const line of parts) {
      if (line.length > 0) onLine(line);
    }
  }
  return rest;
}
