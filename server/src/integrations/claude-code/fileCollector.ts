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
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await walk(relative);
        continue;
      }
      if (!entry.isFile()) continue;
      if (files.length >= MAX_COLLECTED_FILES) {
        truncated = true;
        return;
      }
      // Open once, then confirm the opened handle is the same regular file that
      // lstat reports at this path. A swap to a symlink or another file in
      // between makes the identities differ and the entry is skipped.
      const handle = await open(absolute, "r");
      let bytes: Buffer;
      try {
        const opened = await handle.stat();
        const current = await lstat(absolute);
        if (
          current.isSymbolicLink() ||
          !opened.isFile() ||
          current.dev !== opened.dev ||
          current.ino !== opened.ino
        ) {
          continue;
        }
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
