import type { Server as SocketServer } from "socket.io";
import { getAllowedFrontendOrigins } from "../common/middleware/security";
import type { AuthSession } from "../platform/auth/AuthTypes";
import { createLydellPtyFactory } from "./lydellPtyFactory";
import { PtySessionManager } from "./PtySessionManager";
import { readTerminalConfig } from "./terminalConfig";
import {
  registerTerminalNamespace,
  type TerminalRuntime,
} from "./terminalSocket";

export interface StartTerminalOptions {
  io: SocketServer;
  validateToken: (token: string) => Promise<AuthSession | null>;
  verifyOwnership: (
    projectId: string,
    userId: string,
  ) => boolean | Promise<boolean>;
  env?: NodeJS.ProcessEnv;
}

/**
 * Registers the `/terminal` namespace. The namespace always exists so a client
 * gets a precise `terminal_disabled` error instead of an unknown-namespace one;
 * while the feature is off it admits nobody.
 */
export function startTerminal(options: StartTerminalOptions): TerminalRuntime {
  const env = options.env ?? process.env;
  const config = readTerminalConfig(env);
  const manager = new PtySessionManager(config, createLydellPtyFactory(), env);

  const runtime = registerTerminalNamespace(options.io, {
    config,
    manager,
    validateToken: options.validateToken,
    verifyOwnership: options.verifyOwnership,
    allowedOrigins: getAllowedFrontendOrigins,
    allowLoopbackOrigins: env.NODE_ENV !== "production",
  });

  console.log(
    config.enabled
      ? `[terminal] Claude Code terminal enabled (max ${config.maxSessions} sessions)`
      : `[terminal] disabled: ${config.disabledReason}`,
  );
  return runtime;
}

export { PtySessionManager } from "./PtySessionManager";
export { readTerminalConfig } from "./terminalConfig";
export {
  registerTerminalNamespace,
  TERMINAL_NAMESPACE,
} from "./terminalSocket";
