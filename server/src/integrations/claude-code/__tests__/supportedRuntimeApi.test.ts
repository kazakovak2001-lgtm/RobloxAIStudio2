import { describe, expect, it } from "vitest";
import { supportedRuntimeApiPrompt } from "../supportedRuntimeApi";

describe("supportedRuntimeApiPrompt", () => {
  it("tells the generator to write table types with the optional mark on the value", () => {
    const prompt = supportedRuntimeApiPrompt();

    expect(prompt).toContain("{[Player]: PlayerState?}");
    expect(prompt).toContain("Do not use a '?' before ':' in a table field.");
  });

  it("tells the generator that Humanoid has no Kill method", () => {
    const prompt = supportedRuntimeApiPrompt();

    expect(prompt).toContain("no Humanoid:Kill() method");
    expect(prompt).toContain("humanoid.Health = 0");
  });
});
