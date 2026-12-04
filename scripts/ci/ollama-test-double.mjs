#!/usr/bin/env node
/**
 * Ollama-compatible HTTP test double for CI.
 *
 * Ollama is the only permitted LLM provider (see DECISION_LOG), and the
 * chat/concept routes now answer 503 when no provider is configured. The
 * production-contract job therefore needs *something* that speaks Ollama's
 * HTTP protocol. This is that something.
 *
 * What it is: a deterministic protocol stand-in. It implements only the two
 * endpoints the backend provider uses:
 *   GET  /api/tags      health check
 *   POST /api/generate  NDJSON stream (`response` fragments, then `done`)
 *
 * What it is NOT: a model, a provider, or evidence of model quality. A green
 * run proves the HTTP contract and the persistence/response plumbing, never
 * that generated content is any good. Output is labelled as such.
 *
 * When the request carries a JSON-schema `format`, the reply is a minimal
 * instance of that schema so downstream structured-output validation runs on
 * real parsed JSON rather than free text.
 *
 * Usage: PORT=11435 HOST=0.0.0.0 node scripts/ci/ollama-test-double.mjs
 */
import { createServer } from "node:http";

const PORT = Number(process.env.PORT ?? 11435);
const HOST = process.env.HOST ?? "0.0.0.0";
const MODEL = process.env.OLLAMA_TEST_DOUBLE_MODEL ?? "test-double";
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const MAX_DEPTH = 8;

const stats = { tags: 0, generate: 0, structured: 0, freeform: 0 };

export const FREEFORM_REPLY =
  "Test double reply. This is a deterministic CI stand-in for Ollama, not model output.";

function pickType(schema) {
  const type = schema.type;
  if (Array.isArray(type)) return type.find((t) => t !== "null") ?? "null";
  if (type) return type;
  if (schema.properties) return "object";
  if (schema.items) return "array";
  return undefined;
}

/** Smallest deterministic value that satisfies the common JSON-schema keywords. */
export function instanceFromSchema(schema, depth = 0) {
  if (typeof schema !== "object" || schema === null) return null;
  if (depth > MAX_DEPTH) return null;
  if ("const" in schema) return schema.const;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    return schema.enum[0];
  }
  const alternatives = schema.anyOf ?? schema.oneOf;
  if (Array.isArray(alternatives) && alternatives.length > 0) {
    return instanceFromSchema(alternatives[0], depth + 1);
  }
  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    return instanceFromSchema(
      Object.assign({}, ...schema.allOf, { allOf: undefined }),
      depth + 1,
    );
  }

  switch (pickType(schema)) {
    case "object": {
      // Keys come from the request's schema. Collect them as entries and build
      // the object with Object.fromEntries (own data properties only) so a key
      // such as "__proto__" can never reach the prototype chain.
      const entries = new Map();
      for (const [key, sub] of Object.entries(schema.properties ?? {})) {
        entries.set(key, instanceFromSchema(sub, depth + 1));
      }
      for (const key of schema.required ?? []) {
        if (typeof key === "string" && !entries.has(key)) {
          entries.set(key, null);
        }
      }
      return Object.fromEntries(entries);
    }
    case "array": {
      const count = Math.max(1, Number(schema.minItems ?? 1));
      return Array.from({ length: Math.min(count, 3) }, () =>
        instanceFromSchema(schema.items ?? {}, depth + 1),
      );
    }
    case "string": {
      if (schema.format === "date-time") return "2026-01-01T00:00:00.000Z";
      if (schema.format === "date") return "2026-01-01";
      if (schema.format === "uri") return "https://example.invalid/";
      let text = "test-double";
      const min = Number(schema.minLength ?? 0);
      while (text.length < min) text += "-x";
      if (schema.maxLength !== undefined) {
        text = text.slice(0, Number(schema.maxLength));
      }
      return text;
    }
    case "integer":
    case "number": {
      const min = schema.minimum ?? schema.exclusiveMinimum;
      if (typeof min === "number") {
        return schema.exclusiveMinimum !== undefined ? min + 1 : min;
      }
      return typeof schema.maximum === "number" && schema.maximum < 1
        ? schema.maximum
        : 1;
    }
    case "boolean":
      return false;
    case "null":
      return null;
    default:
      return null;
  }
}

/** Strip everything that could forge or split a log line, and bound the length. */
function safeLogValue(value) {
  return String(value)
    .replace(/[^A-Za-z0-9._:/-]/g, "_")
    .slice(0, 64);
}

export function buildReply(body) {
  const format = body?.format;
  if (format && typeof format === "object") {
    stats.structured += 1;
    return JSON.stringify(instanceFromSchema(format));
  }
  if (format === "json") {
    stats.structured += 1;
    return "{}";
  }
  stats.freeform += 1;
  return FREEFORM_REPLY;
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

export function createDouble() {
  return createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      if (req.method === "GET" && url.pathname === "/api/tags") {
        stats.tags += 1;
        return sendJson(res, 200, {
          models: [{ name: MODEL, model: MODEL }],
        });
      }
      if (req.method === "GET" && url.pathname === "/api/version") {
        return sendJson(res, 200, { version: "test-double" });
      }
      if (req.method === "GET" && url.pathname === "/__stats") {
        return sendJson(res, 200, stats);
      }
      if (req.method === "POST" && url.pathname === "/api/generate") {
        stats.generate += 1;
        const body = await readJson(req);
        const reply = buildReply(body);
        const model = typeof body.model === "string" ? body.model : MODEL;
        console.log(
          `[ollama-test-double] generate model=${safeLogValue(model)} structured=${
            body.format !== undefined
          } chars=${reply.length}`,
        );
        res.writeHead(200, { "Content-Type": "application/x-ndjson" });
        const third = Math.max(1, Math.ceil(reply.length / 3));
        for (let i = 0; i < reply.length; i += third) {
          res.write(
            `${JSON.stringify({
              model,
              response: reply.slice(i, i + third),
              done: false,
            })}\n`,
          );
        }
        res.end(
          `${JSON.stringify({
            model,
            response: "",
            done: true,
            done_reason: "stop",
            eval_count: Math.ceil(reply.length / 4),
          })}\n`,
        );
        return undefined;
      }
      return sendJson(res, 404, { error: "not implemented by test double" });
    } catch (error) {
      return sendJson(res, 400, {
        error: error instanceof Error ? error.message : "bad request",
      });
    }
  });
}

if (
  import.meta.url === `file://${process.argv[1].replace(/\\/g, "/")}` ||
  process.argv[1]?.endsWith("ollama-test-double.mjs")
) {
  const server = createDouble();
  server.listen(PORT, HOST, () => {
    console.log(`[ollama-test-double] listening on ${HOST}:${PORT}`);
  });
  const stop = () => server.close(() => process.exit(0));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
