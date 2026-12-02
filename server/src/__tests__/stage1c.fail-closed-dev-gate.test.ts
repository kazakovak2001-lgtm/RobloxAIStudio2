import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isDevelopmentRuntime } from "../common/runtime/runtimeEnvironment";
import { isFrontendOriginAllowed } from "../common/middleware/security";

// Stage 1C. An access gate relaxes only for an explicit development or test
// NODE_ENV. An unset or unrecognized value must not open a gate.
describe("isDevelopmentRuntime (fail-closed gate)", () => {
  it("relaxes only for explicit development or test", () => {
    expect(isDevelopmentRuntime({ NODE_ENV: "development" })).toBe(true);
    expect(isDevelopmentRuntime({ NODE_ENV: "test" })).toBe(true);
    expect(isDevelopmentRuntime({ NODE_ENV: "  development " })).toBe(true);
  });

  it("does not relax when NODE_ENV is unset, empty, or unknown", () => {
    expect(isDevelopmentRuntime({})).toBe(false);
    expect(isDevelopmentRuntime({ NODE_ENV: "" })).toBe(false);
    expect(isDevelopmentRuntime({ NODE_ENV: "   " })).toBe(false);
    expect(isDevelopmentRuntime({ NODE_ENV: "staging" })).toBe(false);
    expect(isDevelopmentRuntime({ NODE_ENV: "production" })).toBe(false);
  });
});

describe("CORS origin gate under an unset NODE_ENV", () => {
  let savedNodeEnv: string | undefined;
  let savedFrontendUrl: string | undefined;

  beforeEach(() => {
    savedNodeEnv = process.env.NODE_ENV;
    savedFrontendUrl = process.env.FRONTEND_URL;
    delete process.env.FRONTEND_URL;
  });

  afterEach(() => {
    if (savedNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = savedNodeEnv;
    if (savedFrontendUrl === undefined) delete process.env.FRONTEND_URL;
    else process.env.FRONTEND_URL = savedFrontendUrl;
  });

  it("denies an arbitrary origin when NODE_ENV is unset", () => {
    delete process.env.NODE_ENV;
    expect(isFrontendOriginAllowed("https://evil.example")).toBe(false);
  });

  it("still permits any origin under explicit development", () => {
    process.env.NODE_ENV = "development";
    expect(isFrontendOriginAllowed("https://evil.example")).toBe(true);
  });
});
