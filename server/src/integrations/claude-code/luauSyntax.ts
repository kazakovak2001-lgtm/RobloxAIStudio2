import { readFile } from "node:fs/promises";
import path from "node:path";
import { Lua } from "@luau-rs/luau";
import type { CollectedFile } from "./fileCollector";

export interface LuauSyntaxIssue {
  path: string;
  message: string;
}

const LUAU_SOURCE = /\.(lua|luau)$/i;

/**
 * Compiles every generated Luau file with the upstream Luau v739 parser and returns
 * the files that do not parse. A checker failure throws: a generation is not
 * reported as valid when its files could not be checked.
 */
export async function findLuauSyntaxIssues(
  projectDirectory: string,
  files: readonly CollectedFile[],
): Promise<LuauSyntaxIssue[]> {
  const sources = files.filter((file) => LUAU_SOURCE.test(file.path));
  if (sources.length === 0) return [];

  const lua = await Lua.create({ sandbox: true });
  const issues: LuauSyntaxIssue[] = [];
  for (const file of sources) {
    const source = await readFile(
      path.join(projectDirectory, file.path),
      "utf8",
    );
    try {
      lua.compile(source);
    } catch (error) {
      issues.push({
        path: file.path,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return issues;
}
