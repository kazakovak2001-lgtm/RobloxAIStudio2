import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * FIX-03 — a project that belongs to another user is refused with 404, the
 * same status and body as a project that does not exist. The global
 * body/query ownership guard in index.ts used to answer 403 "Project access
 * denied", which confirmed that a foreign project id exists and disagreed with
 * every project-scoped route (requireOwned / denyAsAbsent answer 404).
 */
const indexSource = fs.readFileSync(
  path.resolve(__dirname, "../index.ts"),
  "utf8",
);

function ownershipGuardBlock(): string {
  const start = indexSource.indexOf("const candidates = [");
  expect(start, "global ownership guard registration").toBeGreaterThanOrEqual(
    0,
  );
  const end = indexSource.indexOf("next();", start);
  expect(end, "guard block terminator").toBeGreaterThan(start);
  return indexSource.slice(start, end);
}

describe("FIX-03 foreign project answers 404 at the global guard", () => {
  it("does not deny a foreign project with 403", () => {
    const block = ownershipGuardBlock();
    expect(block).not.toMatch(/status\(403\)/);
    expect(block).not.toContain("Project access denied");
  });

  it("denies a foreign project with the same 404 body as an unknown project", () => {
    const block = ownershipGuardBlock();
    expect(block).toMatch(
      /res\.status\(404\)\.json\(\{ success: false, error: "Project not found" \}\);/,
    );
  });
});
