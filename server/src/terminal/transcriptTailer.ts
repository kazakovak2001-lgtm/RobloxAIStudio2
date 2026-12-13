/**
 * Read-only tail of the transcript of ONE Claude Code session started by this
 * terminal.
 *
 * What it will read:
 *   <configDir>/projects/<cwd encoded>/<session>.jsonl
 * and nothing else. The directory name is derived from the session's own
 * working directory (never listed or searched for), its real path must stay
 * inside `<configDir>/projects`, links are refused, and only a `.jsonl` file
 * created after this session was spawned is accepted. A file is trusted only
 * once an entry in it names exactly this session's working directory; a file
 * that names a different one is rejected for good. It never writes, never
 * lists other project directories and never opens any other file.
 */

import {
  closeSync,
  constants,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  fstatSync,
} from "node:fs";
import path from "node:path";
import { parseTranscriptLine, type TranscriptEntry } from "./transcriptParser";

const MAX_READ_PER_POLL = 1024 * 1024;
const MAX_PENDING_BYTES = 2 * 1024 * 1024;
const MAX_HELD_ENTRIES = 200;
const MAX_SEEN_IDS = 5000;
const CLOCK_SKEW_MS = 2000;

export interface TranscriptTailerOptions {
  /** The session's working directory (the real path it was spawned in). */
  cwd: string;
  /** Claude Code config directory of the spawned process. */
  configDir: string;
  /** Epoch ms when the pty was spawned; older files are never read. */
  spawnedAt: number;
  onEntry(entry: TranscriptEntry): void;
  pollMs?: number;
}

/** Claude Code names a project directory after the cwd, non-alphanumerics as "-". */
export function encodeProjectDirName(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, "-");
}

function normalizeCwd(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isInside(root: string, candidate: string): boolean {
  const a = process.platform === "win32" ? root.toLowerCase() : root;
  const b = process.platform === "win32" ? candidate.toLowerCase() : candidate;
  const rel = path.relative(a, b);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export class TranscriptTailer {
  private timer: NodeJS.Timeout | null = null;
  private projectDir: string | null = null;
  private file: string | null = null;
  private offset = 0;
  private pending: Buffer = Buffer.alloc(0);
  private verified = false;
  private held: Array<Omit<TranscriptEntry, "seq">> = [];
  private readonly rejected = new Set<string>();
  private readonly seen = new Set<string>();
  private seq = 0;
  private stopped = false;
  private readonly expectedCwd: string;

  constructor(private readonly options: TranscriptTailerOptions) {
    this.expectedCwd = normalizeCwd(options.cwd);
  }

  start(): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => this.poll(), this.options.pollMs ?? 500);
    this.timer.unref?.();
  }

  /** Flush what is already on disk once, then stop for good. */
  stop(): void {
    if (this.stopped) return;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.poll();
    this.stopped = true;
  }

  /** Public for tests; never throws. */
  poll(): void {
    if (this.stopped) return;
    try {
      if (!this.projectDir) this.projectDir = this.resolveProjectDir();
      if (!this.projectDir) return;
      if (!this.file) this.file = this.pickFile(this.projectDir);
      if (!this.file) return;
      this.readNew(this.file);
    } catch {
      // A transient I/O problem must not affect the terminal; try next tick.
    }
  }

  private resolveProjectDir(): string | null {
    let projectsRoot: string;
    try {
      projectsRoot = realpathSync(
        path.join(this.options.configDir, "projects"),
      );
    } catch {
      return null; // Claude Code has not created it yet.
    }
    const name = encodeProjectDirName(this.options.cwd);
    const variants = new Set([name]);
    if (/^[A-Za-z]-/.test(name)) {
      variants.add(name[0]!.toUpperCase() + name.slice(1));
      variants.add(name[0]!.toLowerCase() + name.slice(1));
    }
    for (const variant of variants) {
      const candidate = path.join(projectsRoot, variant);
      try {
        const stat = lstatSync(candidate);
        if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
        const real = realpathSync(candidate);
        if (isInside(projectsRoot, real)) return real;
      } catch {
        // Not there (yet).
      }
    }
    return null;
  }

  private pickFile(projectDir: string): string | null {
    let best: { file: string; born: number } | null = null;
    for (const name of readdirSync(projectDir)) {
      if (!name.endsWith(".jsonl")) continue;
      const file = path.join(projectDir, name);
      if (this.rejected.has(file)) continue;
      try {
        const stat = lstatSync(file);
        if (stat.isSymbolicLink() || !stat.isFile()) continue;
        const born = stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs;
        if (born < this.options.spawnedAt - CLOCK_SKEW_MS) continue;
        if (!isInside(projectDir, realpathSync(file))) continue;
        if (!best || born < best.born) best = { file, born };
      } catch {
        // Vanished between listing and stat.
      }
    }
    if (!best) return null;
    this.offset = 0;
    this.pending = Buffer.alloc(0);
    this.verified = false;
    this.held = [];
    return best.file;
  }

  private readNew(file: string): void {
    // Open first and take every decision from the descriptor, so the file
    // cannot be swapped between a check and the read (no check-then-use).
    let fd: number;
    try {
      fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch {
      return; // Vanished or refused: try again on the next poll.
    }
    let read = 0;
    let buffer: Buffer;
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile()) {
        this.rejected.add(file);
        this.file = null;
        return;
      }
      const size = stat.size;
      if (size < this.offset) {
        // The file was truncated or replaced: start it over.
        this.offset = 0;
        this.pending = Buffer.alloc(0);
      }
      if (size === this.offset) return;
      const length = Math.min(size - this.offset, MAX_READ_PER_POLL);
      buffer = Buffer.alloc(length);
      read = readSync(fd, buffer, 0, length, this.offset);
    } finally {
      closeSync(fd);
    }
    this.offset += read;
    this.pending = Buffer.concat([this.pending, buffer.subarray(0, read)]);

    const lastNewline = this.pending.lastIndexOf(0x0a);
    if (lastNewline === -1) {
      // An unterminated line is kept for the next poll, within a bound.
      if (this.pending.length > MAX_PENDING_BYTES)
        this.pending = Buffer.alloc(0);
      return;
    }
    const complete = this.pending.subarray(0, lastNewline).toString("utf8");
    this.pending = Buffer.from(this.pending.subarray(lastNewline + 1));
    for (const line of complete.split("\n")) {
      if (!this.file) break; // rejected while processing
      this.handleLine(file, line);
    }
  }

  private handleLine(file: string, line: string): void {
    const parsed = parseTranscriptLine(line);
    if (parsed.kind === "invalid") return;

    if (parsed.cwd !== null) {
      if (normalizeCwd(parsed.cwd) !== this.expectedCwd) {
        // A session from somewhere else: never read this file.
        this.rejected.add(file);
        this.file = null;
        this.verified = false;
        this.held = [];
        return;
      }
      if (!this.verified) {
        this.verified = true;
        const held = this.held;
        this.held = [];
        for (const entry of held) this.emit(entry);
      }
    }
    if (parsed.kind !== "entry") return;
    if (!this.verified) {
      if (this.held.length < MAX_HELD_ENTRIES) this.held.push(parsed.entry);
      return;
    }
    this.emit(parsed.entry);
  }

  private emit(entry: Omit<TranscriptEntry, "seq">): void {
    if (entry.id) {
      if (this.seen.has(entry.id)) return;
      if (this.seen.size >= MAX_SEEN_IDS) this.seen.clear();
      this.seen.add(entry.id);
    }
    this.seq += 1;
    this.options.onEntry({
      ...entry,
      id: entry.id || `entry-${this.seq}`,
      seq: this.seq,
    });
  }
}
