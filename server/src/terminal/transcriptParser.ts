/**
 * Turns one JSONL line of a Claude Code session transcript into a small,
 * display-only entry.
 *
 * Transcript content is UNTRUSTED DATA (it contains model output, file
 * contents and tool results). It is reduced to plain, length-limited text and
 * is never interpreted: no markup, no paths are opened, nothing is executed.
 * Thinking blocks, sidechains, metadata and system records are dropped.
 */

export const MAX_LINE_CHARS = 1_000_000;
export const MAX_TEXT_CHARS = 8_000;
export const MAX_PREVIEW_CHARS = 400;
export const MAX_SUMMARY_CHARS = 160;
export const MAX_BLOCKS_PER_ENTRY = 40;

export type TranscriptBlock =
  | { type: "text"; text: string }
  | { type: "tool"; name: string; summary: string }
  | { type: "result"; ok: boolean; preview: string };

export interface TranscriptEntry {
  /** Monotonic per session; assigned by the tailer, used for replay/dedup. */
  seq: number;
  /** Stable id from the transcript (uuid) when present. */
  id: string;
  role: "user" | "assistant";
  at: string | null;
  blocks: TranscriptBlock[];
}

export type ParsedLine =
  | { kind: "entry"; entry: Omit<TranscriptEntry, "seq">; cwd: string | null }
  | { kind: "skip"; cwd: string | null }
  | { kind: "invalid" };

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** Collapse to printable text: drop control characters other than newline/tab. */
function clean(value: string, max: number): string {
  // eslint-disable-next-line no-control-regex
  const stripped = value.replace(
    /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g,
    "",
  );
  return clip(stripped.trim(), max);
}

/** Records Claude Code writes for its own bookkeeping, not for the user. */
const SYSTEM_TEXT =
  /^\s*<(command-name|command-message|command-args|local-command-[a-z-]+|system-reminder|user-prompt-submit-hook|bash-input|bash-stdout|bash-stderr)\b/i;

function summarizeToolInput(name: string, input: unknown): string {
  if (!input || typeof input !== "object") return "";
  const record = input as Record<string, unknown>;
  const pick = (...keys: string[]) => {
    for (const key of keys) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) return value;
    }
    return "";
  };
  const primary =
    pick(
      "command",
      "file_path",
      "path",
      "pattern",
      "url",
      "query",
      "description",
      "prompt",
    ) || Object.keys(record).slice(0, 4).join(", ");
  return clean(primary.replace(/\s+/g, " "), MAX_SUMMARY_CHARS) || name;
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part &&
        typeof part === "object" &&
        (part as { type?: unknown }).type === "text"
          ? String((part as { text?: unknown }).text ?? "")
          : "",
      )
      .join("\n");
  }
  return "";
}

function textBlock(value: unknown): TranscriptBlock | null {
  if (typeof value !== "string" || SYSTEM_TEXT.test(value)) return null;
  const text = clean(value, MAX_TEXT_CHARS);
  return text ? { type: "text", text } : null;
}

export function parseTranscriptLine(line: string): ParsedLine {
  if (!line.trim() || line.length > MAX_LINE_CHARS) return { kind: "invalid" };
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return { kind: "invalid" };
  }
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return { kind: "invalid" };
  }
  const item = record as Record<string, unknown>;
  const cwd = typeof item.cwd === "string" ? item.cwd : null;

  if (item.type !== "user" && item.type !== "assistant")
    return { kind: "skip", cwd };
  if (item.isSidechain === true || item.isMeta === true)
    return { kind: "skip", cwd };

  const message = item.message;
  if (!message || typeof message !== "object") return { kind: "skip", cwd };
  const role = (message as { role?: unknown }).role;
  if (role !== item.type) return { kind: "skip", cwd };

  const content = (message as { content?: unknown }).content;
  const blocks: TranscriptBlock[] = [];

  if (typeof content === "string") {
    const block = textBlock(content);
    if (block) blocks.push(block);
  } else if (Array.isArray(content)) {
    for (const part of content) {
      if (blocks.length >= MAX_BLOCKS_PER_ENTRY) break;
      if (!part || typeof part !== "object") continue;
      const block = part as Record<string, unknown>;
      switch (block.type) {
        case "text": {
          const parsed = textBlock(block.text);
          if (parsed) blocks.push(parsed);
          break;
        }
        case "tool_use": {
          const name = clean(String(block.name ?? "tool"), 60) || "tool";
          blocks.push({
            type: "tool",
            name,
            summary: summarizeToolInput(name, block.input),
          });
          break;
        }
        case "tool_result": {
          blocks.push({
            type: "result",
            ok: block.is_error !== true,
            preview: clean(
              resultText(block.content).replace(/\s+/g, " "),
              MAX_PREVIEW_CHARS,
            ),
          });
          break;
        }
        default:
          // thinking, redacted_thinking, images, anything new: not displayed.
          break;
      }
    }
  }

  if (blocks.length === 0) return { kind: "skip", cwd };
  const uuid = typeof item.uuid === "string" ? item.uuid : "";
  return {
    kind: "entry",
    cwd,
    entry: {
      id: uuid,
      role: item.type,
      at: typeof item.timestamp === "string" ? item.timestamp : null,
      blocks,
    },
  };
}
