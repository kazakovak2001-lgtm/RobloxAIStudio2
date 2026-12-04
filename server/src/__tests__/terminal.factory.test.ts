/**
 * The real pty factory must create Windows ptys with the bundled ConPTY host.
 * Without `useConptyDll`, `pty.kill()` forks a helper that inherits `--watch`
 * from `npm run dev` and crashes the backend (see lydellPtyFactory.ts).
 */

import { afterEach, describe, expect, it, vi } from "vitest";

const spawnCalls: Array<{
  file: string;
  args: string[];
  options: Record<string, unknown>;
}> = [];

vi.mock("@lydell/node-pty", () => ({
  spawn: (file: string, args: string[], options: Record<string, unknown>) => {
    spawnCalls.push({ file, args, options });
    return {
      pid: 1,
      onData: () => undefined,
      onExit: () => undefined,
      write: () => undefined,
      resize: () => undefined,
      kill: () => undefined,
    };
  },
}));

const originalPlatform = process.platform;
const setPlatform = (value: NodeJS.Platform) =>
  Object.defineProperty(process, "platform", { value, configurable: true });

afterEach(() => {
  setPlatform(originalPlatform);
  spawnCalls.length = 0;
});

const request = {
  file: "claude.exe",
  args: [] as string[],
  cwd: "C:/work",
  env: { PATH: "x" },
  cols: 100,
  rows: 30,
};

describe("lydell pty factory", () => {
  it("uses the bundled ConPTY host on Windows", async () => {
    setPlatform("win32");
    const { createLydellPtyFactory } =
      await import("../terminal/lydellPtyFactory");
    await createLydellPtyFactory()(request);
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]!.options.useConptyDll).toBe(true);
    expect(spawnCalls[0]!.args).toEqual([]);
  });

  it("does not set the Windows-only option elsewhere", async () => {
    setPlatform("linux");
    const { createLydellPtyFactory } =
      await import("../terminal/lydellPtyFactory");
    await createLydellPtyFactory()(request);
    expect("useConptyDll" in spawnCalls[0]!.options).toBe(false);
  });

  it("passes the working directory and the allow-listed environment through unchanged", async () => {
    setPlatform("win32");
    const { createLydellPtyFactory } =
      await import("../terminal/lydellPtyFactory");
    await createLydellPtyFactory()(request);
    expect(spawnCalls[0]!.options).toMatchObject({
      cwd: "C:/work",
      env: { PATH: "x" },
      cols: 100,
      rows: 30,
    });
  });
});
