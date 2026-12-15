import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "vitest";
import { findLuauSyntaxIssues } from "../luauSyntax.ts";

async function project(files: Record<string, string>) {
  const root = await mkdtemp(path.join(os.tmpdir(), "luau-syntax-"));
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), content, "utf8");
  }
  return root;
}

describe("findLuauSyntaxIssues", () => {
  it("accepts valid Luau and reports the file that does not parse", async () => {
    const root = await project({
      "Scripts/Server/Good.server.lua":
        "--!strict\nlocal x: number = 1\nreturn x\n",
      "Scripts/Server/Bad.server.lua":
        "--!strict\nlocal states: {[Player]?: number} = {}\n",
      "README.md": "# not Luau\n",
    });
    try {
      const issues = await findLuauSyntaxIssues(root, [
        { path: "Scripts/Server/Good.server.lua", sizeBytes: 0, sha256: "" },
        { path: "Scripts/Server/Bad.server.lua", sizeBytes: 0, sha256: "" },
        { path: "README.md", sizeBytes: 0, sha256: "" },
      ]);
      assert.deepEqual(
        issues.map((issue) => issue.path),
        ["Scripts/Server/Bad.server.lua"],
      );
      assert.ok(issues[0].message.length > 0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("returns no issues when there are no Luau files", async () => {
    const issues = await findLuauSyntaxIssues(os.tmpdir(), [
      { path: "README.md", sizeBytes: 0, sha256: "" },
    ]);
    assert.deepEqual(issues, []);
  });
});
