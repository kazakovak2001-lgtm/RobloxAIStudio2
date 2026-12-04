/**
 * Fail-closed runtime environment classification for authorization gates.
 *
 * Only an explicit development or test NODE_ENV relaxes an access gate. An unset,
 * empty, or unrecognized NODE_ENV is treated as non-development, so a deployment
 * that lost its NODE_ENV does not silently open operator routes or CORS.
 * Production-only guards (`=== "production"`) that do not relax access are not
 * changed by this helper.
 */
export function isDevelopmentRuntime(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const value = env.NODE_ENV?.trim();
  return value === "development" || value === "test";
}
