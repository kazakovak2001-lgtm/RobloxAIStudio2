import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { trackedServerTypeScriptFiles } from "../../../scripts/authorization-source-files";

/**
 * Regression: the authorization matrix must be generated from git-tracked
 * sources only. An untracked route file (present in the working tree but never
 * added) must not change the committed matrix, because a clean checkout in CI
 * does not contain it.
 */
describe("authorization matrix sources are git-tracked only", () => {
  let repo: string;

  const write = (relative: string, content: string) => {
    const absolute = path.join(repo, relative);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, content);
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, stdio: "ignore" });

  beforeAll(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "authz-tracked-"));
    git("init", "-q");
    write("server/src/routes/tracked.ts", 'app.get("/tracked", handler);\n');
    write("server/src/routes/__tests__/tracked.test.ts", "// test\n");
    write("server/src/routes/notes.md", "not typescript\n");
    git("add", "server/src/routes/tracked.ts");
    git("add", "server/src/routes/__tests__/tracked.test.ts");
    git("add", "server/src/routes/notes.md");
    // Present in the working tree, never added: must be ignored.
    write("server/src/routes/billing.ts", 'app.post("/billing", handler);\n');
  });

  afterAll(() => {
    fs.rmSync(repo, { recursive: true, force: true });
  });

  it("ignores untracked route files", () => {
    const files = trackedServerTypeScriptFiles(repo).map((file) =>
      path.relative(repo, file).replaceAll(path.sep, "/"),
    );
    expect(files).toEqual(["server/src/routes/tracked.ts"]);
    expect(files).not.toContain("server/src/routes/billing.ts");
  });

  it("excludes test directories and non-TypeScript files", () => {
    const files = trackedServerTypeScriptFiles(repo);
    expect(files.some((file) => file.includes("__tests__"))).toBe(false);
    expect(files.some((file) => file.endsWith(".md"))).toBe(false);
  });

  it("includes a tracked file that is later modified in the working tree", () => {
    write("server/src/routes/tracked.ts", 'app.put("/tracked", handler);\n');
    const files = trackedServerTypeScriptFiles(repo);
    expect(files).toHaveLength(1);
  });
});
