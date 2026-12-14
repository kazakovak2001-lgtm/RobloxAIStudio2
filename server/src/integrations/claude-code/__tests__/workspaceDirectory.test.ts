import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  WorkspacePathError,
  resolveInsideProject,
} from "../workspaceDirectory";

/**
 * Regression for the path-injection finding on resolveInsideProject: the
 * resolved path must stay inside the project, symlinks must not be followed,
 * and an unknown name must report ENOENT (the route maps it to 404).
 */
describe("resolveInsideProject", () => {
  let root: string;
  let project: string;
  let outside: string;
  let canSymlink = false;

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ws-dir-"));
    project = path.join(root, "project");
    outside = path.join(root, "outside");
    fs.mkdirSync(path.join(project, "src"), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(project, "src", "Main.server.lua"), "print(1)");
    fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
    try {
      fs.symlinkSync(
        path.join(outside, "secret.txt"),
        path.join(project, "link.txt"),
        "file",
      );
      fs.symlinkSync(outside, path.join(project, "linkdir"), "dir");
      canSymlink = true;
    } catch {
      canSymlink = false;
    }
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("resolves a nested file inside the project", async () => {
    const resolved = await resolveInsideProject(project, "src/Main.server.lua");
    expect(resolved).toBe(
      path.join(fs.realpathSync(project), "src", "Main.server.lua"),
    );
  });

  it("accepts backslash separators for a nested file", async () => {
    const resolved = await resolveInsideProject(
      project,
      "src\\Main.server.lua",
    );
    expect(resolved.endsWith(path.join("src", "Main.server.lua"))).toBe(true);
  });

  it.each([
    ["traversal", "../outside/secret.txt"],
    ["backslash traversal", "..\\outside\\secret.txt"],
    ["embedded traversal", "src/../../outside/secret.txt"],
    ["absolute path", path.resolve("/etc/passwd")],
  ])("refuses %s", async (_label, input) => {
    await expect(resolveInsideProject(project, input)).rejects.toBeInstanceOf(
      WorkspacePathError,
    );
  });

  it("reports a missing name as ENOENT", async () => {
    await expect(
      resolveInsideProject(project, "src/Missing.lua"),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.skipIf(!canSymlink)(
    "refuses a symlinked file that points outside",
    async () => {
      await expect(
        resolveInsideProject(project, "link.txt"),
      ).rejects.toBeInstanceOf(WorkspacePathError);
    },
  );

  it.skipIf(!canSymlink)(
    "refuses a symlinked directory that points outside",
    async () => {
      await expect(
        resolveInsideProject(project, "linkdir/secret.txt"),
      ).rejects.toBeInstanceOf(WorkspacePathError);
    },
  );
});
