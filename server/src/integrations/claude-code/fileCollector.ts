import { createHash } from "node:crypto";
import { open, readdir, lstat } from "node:fs/promises";
import path from "node:path";

/** Generation bookkeeping lives here and is never reported as project output. */
export const GENERATION_META_DIRECTORY = ".generation";

export const MAX_COLLECTED_FILES = 500;
export const MAX_COLLECTED_FILE_BYTES = 1024 * 1024;

export interface CollectedFile {
  /** Posix-style path relative to the project directory. */
  path: string;
  sizeBytes: number;
  /** Hex SHA-256 of the file bytes at collection time. */
  sha256: string;
}

export interface CollectionResult {
  files: CollectedFile[];
  truncated: boolean;
  /** Files skipped because they exceed the per-file size cap. */
  oversized: string[];
}

/**
 * Lists regular files produced in a project directory. Symbolic links and
 * other non-regular entries are skipped, so the listing never leaves the
 * project directory.
 */
export async function collectProjectFiles(
  projectDirectory: string,
): Promise<CollectionResult> {
  const files: CollectedFile[] = [];
  const oversized: string[] = [];
  let truncated = false;

  async function walk(relativeDir: string): Promise<void> {
    if (truncated) return;
    const absoluteDir = path.join(projectDirectory, relativeDir);
    const entries = await readdir(absoluteDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (truncated) return;
      const relative = relativeDir
        ? `${relativeDir}/${entry.name}`
        : entry.name;
      if (relativeDir === "" && entry.name === GENERATION_META_DIRECTORY) {
        continue;
      }
      const absolute = path.join(projectDirectory, relative);
      const info = await lstat(absolute);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        await walk(relative);
        continue;
      }
      if (!info.isFile()) continue;
      if (files.length >= MAX_COLLECTED_FILES) {
        truncated = true;
        return;
      }
      if (info.size > MAX_COLLECTED_FILE_BYTES) {
        oversized.push(relative);
        continue;
      }
      // Stat and read through one handle so the size checked is the size read.
      const handle = await open(absolute, "r");
      let bytes: Buffer;
      try {
        const opened = await handle.stat();
        if (!opened.isFile()) continue;
        if (opened.size > MAX_COLLECTED_FILE_BYTES) {
          oversized.push(relative);
          continue;
        }
        bytes = await handle.readFile();
      } finally {
        await handle.close();
      }
      files.push({
        path: relative,
        sizeBytes: bytes.length,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      });
    }
  }

  await walk("");
  return { files, truncated, oversized };
}
