/**
 * Per-project working directory for the Claude Code terminal.
 *
 * The directory name is derived only from a project id that the caller has
 * already proven ownership of, validated against a strict pattern, and the
 * resulting real path must stay inside the configured root. Symlinks and
 * junctions that lead outside the root are refused.
 */

import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import path from "node:path";

const PROJECT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export type WorkspaceResult =
  | { ok: true; dir: string }
  | {
      ok: false;
      code: "invalid_project_id" | "workspace_unavailable" | "workspace_escape";
    };

function normalize(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(normalize(root), normalize(candidate));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function isValidProjectId(projectId: unknown): projectId is string {
  return typeof projectId === "string" && PROJECT_ID_PATTERN.test(projectId);
}

export function resolveProjectWorkspace(
  workspaceRoot: string,
  projectId: unknown,
): WorkspaceResult {
  if (!isValidProjectId(projectId)) {
    return { ok: false, code: "invalid_project_id" };
  }
  let realRoot: string;
  try {
    realRoot = realpathSync(workspaceRoot);
  } catch {
    return { ok: false, code: "workspace_unavailable" };
  }

  const target = path.join(realRoot, projectId);
  try {
    let stat: ReturnType<typeof lstatSync> | null = null;
    try {
      stat = lstatSync(target);
    } catch {
      stat = null;
    }
    if (stat) {
      // A link at the project slot is refused outright, even if it points
      // somewhere harmless: the slot must be a real directory we own.
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        return { ok: false, code: "workspace_escape" };
      }
    } else {
      mkdirSync(target, { recursive: false });
    }
    const realTarget = realpathSync(target);
    if (!isInside(realRoot, realTarget)) {
      return { ok: false, code: "workspace_escape" };
    }
    return { ok: true, dir: realTarget };
  } catch {
    return { ok: false, code: "workspace_unavailable" };
  }
}
