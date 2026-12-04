/**
 * CI-OLLAMA-DOUBLE-1. The production-contract job runs the backend against an
 * Ollama-protocol test double. These tests pin the protocol surface the real
 * OllamaProvider depends on, so the double cannot silently drift from it:
 * NDJSON `response` fragments, a final `done` line with `done_reason`, and a
 * 200 on /api/tags for the health check.
 *
 * The double is a protocol stand-in, not a model. Nothing here asserts
 * anything about generated content quality.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

interface DoubleModule {
  createDouble: () => Server;
  instanceFromSchema: (schema: unknown) => unknown;
  FREEFORM_REPLY: string;
}

let server: Server;
let base: string;
let mod: DoubleModule;

beforeAll(async () => {
  const href = pathToFileURL(
    resolve(process.cwd(), "scripts/ci/ollama-test-double.mjs"),
  ).href;
  mod = (await import(href)) as DoubleModule;
  server = mod.createDouble();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((done) => server.close(() => done()));
});

async function generate(body: unknown): Promise<{
  text: string;
  last: Record<string, unknown>;
  lines: Record<string, unknown>[];
}> {
  const res = await fetch(`${base}/api/generate`, {
    method: "POST",
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(200);
  const lines = (await res.text())
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  const text = lines.map((l) => String(l.response ?? "")).join("");
  return { text, last: lines[lines.length - 1], lines };
}

describe("ollama test double protocol", () => {
  it("answers the health check the provider uses", async () => {
    const res = await fetch(`${base}/api/tags`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { models: { name: string }[] };
    expect(json.models.length).toBeGreaterThan(0);
  });

  it("streams NDJSON fragments and ends with a done line carrying done_reason", async () => {
    const { text, last, lines } = await generate({ model: "m", prompt: "hi" });
    expect(text).toBe(mod.FREEFORM_REPLY);
    expect(lines.length).toBeGreaterThan(2);
    expect(last.done).toBe(true);
    expect(last.done_reason).toBe("stop");
    expect(typeof last.eval_count).toBe("number");
    expect(lines.slice(0, -1).every((l) => l.done === false)).toBe(true);
  });

  it("labels free-form output as not being model output", () => {
    expect(mod.FREEFORM_REPLY.toLowerCase()).toContain("not model output");
  });

  it("returns a parseable instance of a requested JSON schema", async () => {
    const schema = {
      type: "object",
      properties: {
        title: { type: "string", minLength: 20 },
        level: { type: "integer", minimum: 3 },
        tags: { type: "array", items: { type: "string" }, minItems: 2 },
        mode: { enum: ["solo", "co-op"] },
        nested: {
          type: "object",
          properties: { ok: { type: "boolean" } },
          required: ["ok"],
        },
      },
      required: ["title"],
    };
    const { text } = await generate({
      model: "m",
      prompt: "x",
      format: schema,
    });
    const parsed = JSON.parse(text) as Record<string, unknown>;
    expect(String(parsed.title).length).toBeGreaterThanOrEqual(20);
    expect(parsed.level).toBe(3);
    expect(parsed.tags).toHaveLength(2);
    expect(parsed.mode).toBe("solo");
    expect(parsed.nested).toEqual({ ok: false });
  });

  it("returns valid JSON for the plain json format", async () => {
    const { text } = await generate({
      model: "m",
      prompt: "x",
      format: "json",
    });
    expect(JSON.parse(text)).toEqual({});
  });

  it("treats request-controlled schema keys as plain data, never as prototype writes", () => {
    const schema = JSON.parse(
      '{"type":"object","properties":{"__proto__":{"type":"string"},"constructor":{"type":"string"}},"required":["__proto__"]}',
    );
    const out = mod.instanceFromSchema(schema) as Record<string, unknown>;
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.keys(out)).toContain("__proto__");
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(
      Object.prototype.hasOwnProperty.call(Object.prototype, "test-double"),
    ).toBe(false);
  });

  it("is deterministic for the same schema", () => {
    const schema = { type: "array", items: { type: "number" } };
    expect(mod.instanceFromSchema(schema)).toEqual(
      mod.instanceFromSchema(schema),
    );
  });

  it("rejects malformed bodies and unknown routes without crashing", async () => {
    const bad = await fetch(`${base}/api/generate`, {
      method: "POST",
      body: "{not json",
    });
    expect(bad.status).toBe(400);
    const missing = await fetch(`${base}/api/unknown`);
    expect(missing.status).toBe(404);
  });
});
