/**
 * CSRF guard — origin validation for cookie-authenticated unsafe requests.
 *
 * Browser sessions authenticate with httpOnly cookies, which the browser
 * attaches on its own. That ambient authority is what a cross-site request
 * abuses, so a state-changing request that relies on it must come from the
 * configured frontend origin.
 *
 * The guard does not add a token. The cookie is SameSite=Lax and there is one
 * canonical frontend origin, so validating where the request comes from is
 * enough, needs no frontend change and leaves API-key, bearer-token and Studio
 * traffic untouched.
 *
 * Scope, deliberately narrow:
 * - Only POST, PUT, PATCH and DELETE are checked. Safe methods never mutate.
 * - Only requests that carry an auth cookie and no explicit credential
 *   (`Authorization`, `X-API-Key`) are checked. Without a cookie there is no
 *   ambient authority to abuse; an explicit header cannot be attached
 *   cross-site without a CORS preflight, which `corsMiddleware` already refuses
 *   for other origins.
 * - Development and test runtimes are skipped, matching `corsMiddleware`.
 *
 * Mode, from `CSRF_GUARD_MODE`:
 * - `log` (default): evaluate, count and report what would be refused, but let
 *   the request through. Safe to deploy first.
 * - `enforce`: refuse with 403 and no reason.
 * - `off`: do nothing.
 */

import type { NextFunction, Request, Response } from "express";
import { isDevelopmentRuntime } from "../runtime/runtimeEnvironment";
import { getRefreshTokenFromCookies, getTokenFromCookies } from "./cookies";
import { getAllowedFrontendOrigins } from "./security";

export type CsrfGuardMode = "off" | "log" | "enforce";
export type CsrfVerdict = "allow" | "reject";

const UNSAFE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * Resolve the mode. An unrecognised value is an error rather than a silent
 * default: a typo such as `enforced` must not quietly leave the guard in
 * report-only mode.
 */
export function resolveCsrfGuardMode(
  env: NodeJS.ProcessEnv = process.env,
): CsrfGuardMode {
  const raw = env.CSRF_GUARD_MODE?.trim();
  if (raw === undefined || raw === "") return "log";
  if (raw === "off" || raw === "log" || raw === "enforce") return raw;
  throw new Error(
    `CSRF_GUARD_MODE must be one of off, log, enforce (received an unrecognised value)`,
  );
}

function headerValue(req: Request, name: string): string | undefined {
  const value = req.headers[name];
  return typeof value === "string" ? value : undefined;
}

/**
 * Decide whether a request is acceptable. Pure with respect to the request and
 * the environment, so it can be tested without a server.
 */
export function evaluateCsrf(
  req: Request,
  env: NodeJS.ProcessEnv = process.env,
): CsrfVerdict {
  if (!UNSAFE_METHODS.has(req.method)) return "allow";
  if (isDevelopmentRuntime(env)) return "allow";

  // Explicit credentials are not ambient authority.
  if (
    headerValue(req, "authorization") !== undefined ||
    headerValue(req, "x-api-key") !== undefined
  ) {
    return "allow";
  }

  // Nothing for a cross-site request to ride on.
  if (!getTokenFromCookies(req) && !getRefreshTokenFromCookies(req)) {
    return "allow";
  }

  const origin = headerValue(req, "origin");
  if (origin !== undefined) {
    return getAllowedFrontendOrigins(env).includes(origin) ? "allow" : "reject";
  }

  // Browsers send Origin on every cross-origin unsafe request, so a missing
  // Origin is either same-origin or not a browser. Fetch Metadata tells them
  // apart; when it is absent as well, refuse rather than guess.
  const site = headerValue(req, "sec-fetch-site");
  if (site === "same-origin" || site === "none") return "allow";
  return "reject";
}

let wouldRejectCount = 0;

/** Number of requests `log` mode let through that `enforce` would refuse. */
export function getCsrfWouldRejectCount(): number {
  return wouldRejectCount;
}

export function resetCsrfWouldRejectCount(): void {
  wouldRejectCount = 0;
}

export function createCsrfGuard(
  env: NodeJS.ProcessEnv = process.env,
): (req: Request, res: Response, next: NextFunction) => void {
  const mode = resolveCsrfGuardMode(env);

  return (req, res, next) => {
    if (mode === "off") {
      next();
      return;
    }
    if (evaluateCsrf(req, env) === "allow") {
      next();
      return;
    }
    if (mode === "log") {
      wouldRejectCount += 1;
      // Static text only: nothing taken from the request is written to the log.
      console.warn(
        `[csrf-guard] log mode: a cookie-authenticated unsafe request would be refused (total ${wouldRejectCount})`,
      );
      next();
      return;
    }
    res.status(403).json({ success: false, error: "Origin not allowed" });
  };
}
