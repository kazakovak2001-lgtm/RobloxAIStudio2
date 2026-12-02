import type { Server as HttpServer } from "node:http";

/**
 * Anything that owns the HTTP listener and can be closed. Socket.IO's
 * `io.close()` satisfies this: it disconnects every socket, closes the engine,
 * then closes the attached HTTP server.
 */
export interface ClosableSocketServer {
  close(): Promise<unknown> | unknown;
}

export type NetworkCloseOutcome = "closed" | "forced";

/**
 * Stage 1F. Closes the Socket.IO server and the HTTP listener during shutdown.
 *
 * `httpServer.close()` alone waits for every open connection, and an open
 * WebSocket or an in-flight request keeps it pending forever, so shutdown would
 * never reach its exit. This closes Socket.IO first (which ends the WebSocket
 * connections), then waits up to `timeoutMs`. After the timeout it force-closes
 * the remaining HTTP connections so the listener can finish closing.
 */
export async function closeNetworkServers(options: {
  socketServer: ClosableSocketServer;
  httpServer: HttpServer;
  timeoutMs: number;
}): Promise<NetworkCloseOutcome> {
  const { socketServer, httpServer, timeoutMs } = options;
  const closed = Promise.resolve()
    .then(() => socketServer.close())
    .catch(() => undefined);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timed-out">((resolve) => {
    timer = setTimeout(() => resolve("timed-out"), timeoutMs);
  });

  try {
    const first = await Promise.race([
      closed.then(() => "closed" as const),
      timedOut,
    ]);
    if (first === "closed") return "closed";
    httpServer.closeAllConnections();
    await closed;
    return "forced";
  } finally {
    clearTimeout(timer);
  }
}
