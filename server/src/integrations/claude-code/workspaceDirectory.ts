import { mkdir, readdir, realpath } from "node:fs/promises";
import path from "node:path";

/** Project ids are restricted to a safe token; anything else is refused. */
const PROJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export class WorkspacePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkspacePathError";
  }
}

export function assertSafeProjectId(projectId: string): void {
  if (!PROJECT_ID_PATTERN.test(projectId)) {
    throw new WorkspacePathError("Project id is not a safe directory name.");
  }
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative.length > 0 &&
    !relative.startsWith("..") &&
    !path.isAbsolute(relative)
  );
}

/**
 * Returns the directory of one project, creating it if needed. The real path
 * (after symlink resolution) must stay inside the projects root, so a planted
 * link cannot redirect generation into another project or the machine.
 */
export async function ensureProjectDirectory(
  projectsRoot: string,
  projectId: string,
): Promise<string> {
  assertSafeProjectId(projectId);
  await mkdir(projectsRoot, { recursive: true });
  const rootReal = await realpath(projectsRoot);
  const candidate = path.join(rootReal, projectId);
  await mkdir(candidate, { recursive: true });
  const candidateReal = await realpath(candidate);
  if (!isInside(rootReal, candidateReal)) {
    throw new WorkspacePathError(
      "Project directory escapes the projects root.",
    );
  }
  return candidateReal;
}

/**
 * Resolves a relative path inside an existing project directory. Refuses
 * absolute paths, traversal, and any resolved path outside the directory.
 */
export async function resolveInsideProject(
  projectDirectory: string,
  relativePath: string,
): Promise<string> {
  if (
    relativePath.length === 0 ||
    path.isAbsolute(relativePath) ||
    relativePath.includes("\0")
  ) {
    throw new WorkspacePathError("Path must be a relative file path.");
  }
  // Defence in depth: no parent or empty segments, before any path is built.
  const segments = relativePath.split(/[\\/]+/);
  if (segments.some((segment) => segment === ".." || segment === "")) {
    throw new WorkspacePathError("Path must be a relative file path.");
  }
  const base = await realpath(projectDirectory);
  // Walk the path one name at a time. Each name is taken from the directory's
  // own listing, never from the request string, so no request-controlled text
  // reaches a path-resolving call. Symlinks are refused at every level, so the
  // walk can never leave the project.
  let current = base;
  for (const segment of segments) {
    const entries = await readdir(current, { withFileTypes: true });
    const entry = entries.find((candidate) => candidate.name === segment);
    if (!entry) {
      throw Object.assign(new Error("Path not found in the project."), {
        code: "ENOENT",
      });
    }
    if (entry.isSymbolicLink()) {
      throw new WorkspacePathError(
        "Path resolves outside the project directory.",
      );
    }
    current = path.join(current, entry.name);
  }
  if (!isInside(base, current)) {
    throw new WorkspacePathError("Path escapes the project directory.");
  }
  return current;
}
