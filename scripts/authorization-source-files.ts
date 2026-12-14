import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/**
 * Lists the server TypeScript sources the authorization matrix is generated
 * from. Only git-tracked files count: the committed matrix must match what a
 * clean checkout produces, so untracked working-tree files (for example a
 * route file that exists locally but was never added) are ignored.
 *
 * Test directories are excluded, as before.
 */
export function trackedServerTypeScriptFiles(repositoryRoot: string): string[] {
  const output = execFileSync("git", ["ls-files", "-z", "--", "server/src"], {
    cwd: repositoryRoot,
    encoding: "utf8",
  });
  return output
    .split("\0")
    .filter((relative) => relative.endsWith(".ts"))
    .filter((relative) => !relative.split("/").includes("__tests__"))
    .map((relative) => path.join(repositoryRoot, relative))
    .filter((absolute) => fs.existsSync(absolute))
    .sort();
}
