/**
 * Messages view: transcript parsing and the read-only tailer.
 * The tailer is driven against real temporary directories so the path and
 * link guarantees are exercised on the real filesystem.
 */

import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_BLOCKS_PER_ENTRY,
  MAX_PREVIEW_CHARS,
  MAX_SUMMARY_CHARS,
  MAX_TEXT_CHARS,
  parseTranscriptLine,
  type TranscriptEntry,
} from "../terminal/transcriptParser";
import {
  encodeProjectDirName,
  TranscriptTailer,
} from "../terminal/transcriptTailer";

const line = (value: unknown) => JSON.stringify(value);
const user = (content: unknown, extra: Record<string, unknown> = {}) =>
  line({
    type: "user",
    uuid: `u-${Math.random()}`,
    message: { role: "user", content },
    ...extra,
  });
const assistant = (content: unknown, extra: Record<string, unknown> = {}) =>
  line({
    type: "assistant",
    uuid: `a-${Math.random()}`,
    message: { role: "assistant", content },
    ...extra,
  });

describe("transcript parsing", () => {
  it("reads a plain user prompt and an assistant answer", () => {
    const u = parseTranscriptLine(user("Make the door open"));
    expect(u).toMatchObject({
      kind: "entry",
      entry: {
        role: "user",
        blocks: [{ type: "text", text: "Make the door open" }],
      },
    });
    const a = parseTranscriptLine(assistant([{ type: "text", text: "Done." }]));
    expect(a).toMatchObject({
      kind: "entry",
      entry: { role: "assistant", blocks: [{ type: "text", text: "Done." }] },
    });
  });

  it("turns tool calls and results into compact one-line blocks", () => {
    const call = parseTranscriptLine(
      assistant([
        {
          type: "tool_use",
          id: "t1",
          name: "Bash",
          input: { command: "npm test\n  --silent" },
        },
      ]),
    );
    expect(call).toMatchObject({
      kind: "entry",
      entry: {
        blocks: [{ type: "tool", name: "Bash", summary: "npm test --silent" }],
      },
    });
    const result = parseTranscriptLine(
      user([
        {
          type: "tool_result",
          tool_use_id: "t1",
          content: [{ type: "text", text: "ok\nall passed" }],
        },
      ]),
    );
    expect(result).toMatchObject({
      kind: "entry",
      entry: {
        role: "user",
        blocks: [{ type: "result", ok: true, preview: "ok all passed" }],
      },
    });
    const failed = parseTranscriptLine(
      user([{ type: "tool_result", content: "boom", is_error: true }]),
    );
    expect(failed).toMatchObject({
      entry: { blocks: [{ type: "result", ok: false, preview: "boom" }] },
    });
  });

  it("never shows thinking, sidechains, metadata or system records", () => {
    expect(
      parseTranscriptLine(
        assistant([{ type: "thinking", thinking: "secret reasoning" }]),
      ),
    ).toMatchObject({ kind: "skip" });
    const mixed = parseTranscriptLine(
      assistant([
        { type: "thinking", thinking: "x" },
        { type: "redacted_thinking", data: "y" },
        { type: "text", text: "visible" },
      ]),
    );
    expect(JSON.stringify(mixed)).not.toMatch(/reasoning|redacted|"x"|"y"/);
    expect(mixed).toMatchObject({
      entry: { blocks: [{ type: "text", text: "visible" }] },
    });
    expect(
      parseTranscriptLine(
        assistant([{ type: "text", text: "sub" }], { isSidechain: true }),
      ),
    ).toMatchObject({ kind: "skip" });
    expect(parseTranscriptLine(user("meta", { isMeta: true }))).toMatchObject({
      kind: "skip",
    });
    for (const type of [
      "queue-operation",
      "attachment",
      "file-history-snapshot",
      "last-prompt",
      "custom-title",
      "system",
      "summary",
    ]) {
      expect(parseTranscriptLine(line({ type, cwd: "C:/x" }))).toMatchObject({
        kind: "skip",
      });
    }
    for (const text of [
      "<command-name>/clear</command-name>",
      "<local-command-stdout>hi</local-command-stdout>",
      "<system-reminder>do things</system-reminder>",
    ]) {
      expect(parseTranscriptLine(user(text))).toMatchObject({ kind: "skip" });
    }
  });

  it("rejects role mismatches, invalid JSON, oversized lines and non-objects", () => {
    expect(
      parseTranscriptLine(
        line({ type: "assistant", message: { role: "user", content: "x" } }),
      ),
    ).toMatchObject({ kind: "skip" });
    expect(parseTranscriptLine("{not json")).toEqual({ kind: "invalid" });
    expect(parseTranscriptLine("[1,2]")).toEqual({ kind: "invalid" });
    expect(parseTranscriptLine("")).toEqual({ kind: "invalid" });
    expect(parseTranscriptLine("x".repeat(1_000_001))).toEqual({
      kind: "invalid",
    });
  });

  it("bounds text, previews, summaries and block counts", () => {
    const long = parseTranscriptLine(
      assistant([{ type: "text", text: "a".repeat(50_000) }]),
    ) as any;
    expect(long.entry.blocks[0].text.length).toBeLessThanOrEqual(
      MAX_TEXT_CHARS,
    );
    const tool = parseTranscriptLine(
      assistant([
        {
          type: "tool_use",
          name: "Write",
          input: { file_path: "p".repeat(2000) },
        },
      ]),
    ) as any;
    expect(tool.entry.blocks[0].summary.length).toBeLessThanOrEqual(
      MAX_SUMMARY_CHARS,
    );
    const result = parseTranscriptLine(
      user([{ type: "tool_result", content: "r".repeat(9000) }]),
    ) as any;
    expect(result.entry.blocks[0].preview.length).toBeLessThanOrEqual(
      MAX_PREVIEW_CHARS,
    );
    const many = parseTranscriptLine(
      assistant(
        Array.from({ length: 200 }, (_, i) => ({
          type: "text",
          text: `t${i}`,
        })),
      ),
    ) as any;
    expect(many.entry.blocks).toHaveLength(MAX_BLOCKS_PER_ENTRY);
  });

  it("strips terminal control characters and keeps content as inert text", () => {
    const parsed = parseTranscriptLine(
      assistant([
        {
          type: "text",
          text: "hi\u001b[2J\u0007 <img src=x onerror=alert(1)>",
        },
      ]),
    ) as any;
    const text: string = parsed.entry.blocks[0].text;
    expect(text).not.toMatch(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/);
    expect(text).toContain("<img src=x onerror=alert(1)>"); // data, rendered as text by the UI
  });

  it("reports the working directory a record names", () => {
    expect(
      parseTranscriptLine(line({ type: "attachment", cwd: "C:/work/a" })),
    ).toEqual({ kind: "skip", cwd: "C:/work/a" });
    expect(parseTranscriptLine(user("x"))).toMatchObject({ cwd: null });
  });
});

describe("transcript tailer", () => {
  let home: string;
  let configDir: string;
  let cwd: string;
  let projectDir: string;
  let outside: string;
  const entries: TranscriptEntry[] = [];

  const tailer = (
    overrides: Partial<ConstructorParameters<typeof TranscriptTailer>[0]> = {},
  ) =>
    new TranscriptTailer({
      cwd,
      configDir,
      spawnedAt: Date.now(),
      onEntry: (entry) => entries.push(entry),
      ...overrides,
    });
  const transcript = (name = "session.jsonl") => path.join(projectDir, name);
  const withCwd = (record: Record<string, unknown>) => line({ cwd, ...record });
  const userLine = (text: string, id: string) =>
    line({
      type: "user",
      uuid: id,
      cwd,
      message: { role: "user", content: text },
    });

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "tailer-home-"));
    configDir = path.join(home, ".claude");
    cwd = path.join(home, "workspace", "proj-1");
    mkdirSync(cwd, { recursive: true });
    outside = mkdtempSync(path.join(tmpdir(), "tailer-outside-"));
    projectDir = path.join(configDir, "projects", encodeProjectDirName(cwd));
    entries.length = 0;
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it("names the project directory the way Claude Code does", () => {
    expect(
      encodeProjectDirName("C:\\Users\\akaza\\Downloads\\RobloxAIStudio2"),
    ).toBe("C--Users-akaza-Downloads-RobloxAIStudio2");
  });

  it("waits quietly until the directory and file exist, then follows the file", () => {
    const t = tailer();
    t.poll();
    expect(entries).toHaveLength(0);
    mkdirSync(projectDir, { recursive: true });
    t.poll();
    expect(entries).toHaveLength(0);
    writeFileSync(transcript(), userLine("hello", "u1") + "\n");
    t.poll();
    expect(entries.map((e) => e.blocks)).toEqual([
      [{ type: "text", text: "hello" }],
    ]);
    appendFileSync(transcript(), userLine("second", "u2") + "\n");
    t.poll();
    expect(entries.map((e) => e.seq)).toEqual([1, 2]);
    t.stop();
  });

  it("ignores files that existed before the session was spawned", () => {
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      transcript("old.jsonl"),
      userLine("old conversation", "old1") + "\n",
    );
    const t = tailer({ spawnedAt: Date.now() + 60_000 });
    t.poll();
    appendFileSync(
      transcript("old.jsonl"),
      userLine("more old", "old2") + "\n",
    );
    t.poll();
    expect(entries).toHaveLength(0);
    t.stop();
  });

  it("holds a partial line until it is complete and emits it once", () => {
    mkdirSync(projectDir, { recursive: true });
    const full = userLine("split across writes", "u1");
    writeFileSync(transcript(), full.slice(0, 30));
    const t = tailer();
    t.poll();
    expect(entries).toHaveLength(0);
    appendFileSync(transcript(), full.slice(30) + "\n");
    t.poll();
    t.poll();
    expect(entries).toHaveLength(1);
    t.stop();
  });

  it("handles multi-byte characters split across reads", () => {
    mkdirSync(projectDir, { recursive: true });
    const bytes = Buffer.from(
      userLine("Příliš žluťoučký kůň", "u1") + "\n",
      "utf8",
    );
    writeFileSync(transcript(), bytes.subarray(0, bytes.length - 12));
    const t = tailer();
    t.poll();
    appendFileSync(transcript(), bytes.subarray(bytes.length - 12));
    t.poll();
    expect(entries[0]!.blocks).toEqual([
      { type: "text", text: "Příliš žluťoučký kůň" },
    ]);
    t.stop();
  });

  it("does not repeat an entry whose id it already delivered", () => {
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      transcript(),
      userLine("a", "same") + "\n" + userLine("a again", "same") + "\n",
    );
    const t = tailer();
    t.poll();
    expect(entries).toHaveLength(1);
    t.stop();
  });

  it("starts the file over if it is truncated", () => {
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      transcript(),
      userLine(
        "a first message that is clearly longer than the replacement",
        "u1",
      ) + "\n",
    );
    const t = tailer();
    t.poll();
    truncateSync(transcript(), 0);
    // Shorter than what was read, so the size shows the file was replaced.
    writeFileSync(transcript(), userLine("new", "u9") + "\n");
    t.poll();
    expect(entries.map((e) => e.id)).toEqual(["u1", "u9"]);
    t.stop();
  });

  it("rejects, for good, a file that names a different working directory", () => {
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      transcript(),
      line({ type: "attachment", cwd: path.join(home, "somewhere-else") }) +
        "\n" +
        userLine("not ours", "x1") +
        "\n",
    );
    const t = tailer();
    t.poll();
    appendFileSync(transcript(), userLine("still not ours", "x2") + "\n");
    t.poll();
    expect(entries).toHaveLength(0);
    t.stop();
  });

  it("holds entries until a record proves the working directory", () => {
    mkdirSync(projectDir, { recursive: true });
    const noCwd = line({
      type: "user",
      uuid: "n1",
      message: { role: "user", content: "early" },
    });
    writeFileSync(transcript(), noCwd + "\n");
    const t = tailer();
    t.poll();
    expect(entries).toHaveLength(0);
    appendFileSync(transcript(), withCwd({ type: "attachment" }) + "\n");
    t.poll();
    expect(entries.map((e) => e.id)).toEqual(["n1"]);
    t.stop();
  });

  it("never reads another project's directory", () => {
    const other = path.join(
      configDir,
      "projects",
      encodeProjectDirName(path.join(home, "workspace", "proj-2")),
    );
    mkdirSync(other, { recursive: true });
    writeFileSync(
      path.join(other, "s.jsonl"),
      userLine("someone else's chat", "o1") + "\n",
    );
    const t = tailer();
    t.poll();
    expect(entries).toHaveLength(0);
    t.stop();
  });

  it("refuses a project directory that is a link leading outside projects/", () => {
    mkdirSync(path.join(configDir, "projects"), { recursive: true });
    writeFileSync(
      path.join(outside, "s.jsonl"),
      userLine("outside", "o1") + "\n",
    );
    try {
      symlinkSync(outside, projectDir, "junction");
    } catch {
      return; // links unavailable here
    }
    const t = tailer();
    t.poll();
    expect(entries).toHaveLength(0);
    t.stop();
  });

  it("refuses a transcript file that is a link", () => {
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      path.join(outside, "real.jsonl"),
      userLine("linked", "l1") + "\n",
    );
    try {
      symlinkSync(path.join(outside, "real.jsonl"), transcript(), "file");
    } catch {
      return; // file links need privileges on Windows
    }
    const t = tailer();
    t.poll();
    expect(entries).toHaveLength(0);
    t.stop();
  });

  it("only considers .jsonl files", () => {
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(transcript("notes.txt"), userLine("text file", "t1") + "\n");
    const t = tailer();
    t.poll();
    expect(entries).toHaveLength(0);
    t.stop();
  });

  it("survives garbage lines between valid ones", () => {
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(
      transcript(),
      "not json\n" + userLine("ok", "u1") + "\n{broken\n",
    );
    const t = tailer();
    t.poll();
    expect(entries).toHaveLength(1);
    t.stop();
  });

  it("stop reads what is already on disk once, then never again, and leaves no timer", () => {
    vi.useFakeTimers();
    try {
      mkdirSync(projectDir, { recursive: true });
      writeFileSync(transcript(), userLine("before stop", "u1") + "\n");
      const t = tailer({ spawnedAt: Date.now() - 1000 });
      t.start();
      expect(vi.getTimerCount()).toBe(1);
      t.stop();
      expect(entries.map((e) => e.id)).toEqual(["u1"]); // final flush
      expect(vi.getTimerCount()).toBe(0);
      appendFileSync(transcript(), userLine("after stop", "u2") + "\n");
      vi.advanceTimersByTime(5000);
      t.poll();
      expect(entries).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
