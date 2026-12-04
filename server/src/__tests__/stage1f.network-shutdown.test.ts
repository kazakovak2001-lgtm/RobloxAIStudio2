import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { closeNetworkServers } from "../common/runtime/networkShutdown";

// Stage 1F. Shutdown must finish even while a request or WebSocket is open.
describe("closeNetworkServers (stage 1F)", () => {
  const openClients: http.ClientRequest[] = [];
  const servers: http.Server[] = [];

  afterEach(() => {
    for (const req of openClients.splice(0)) req.destroy();
    for (const server of servers.splice(0)) server.closeAllConnections();
  });

  function listen(handler: http.RequestListener): Promise<http.Server> {
    const server = http.createServer(handler);
    servers.push(server);
    return new Promise((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve(server));
    });
  }

  function closeViaServer(server: http.Server) {
    return {
      close: () =>
        new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }

  it("reports closed when no connection is open", async () => {
    const server = await listen((_req, res) => res.end("ok"));
    const outcome = await closeNetworkServers({
      socketServer: closeViaServer(server),
      httpServer: server,
      timeoutMs: 1000,
    });
    expect(outcome).toBe("closed");
    expect(server.listening).toBe(false);
  });

  it("finishes with forced close when an in-flight request never ends", async () => {
    // The handler never responds, so httpServer.close() alone would hang.
    const server = await listen(() => undefined);
    const port = (server.address() as AddressInfo).port;
    const client = http.get({ host: "127.0.0.1", port, path: "/" });
    client.on("error", () => undefined);
    openClients.push(client);
    await new Promise((resolve) => setTimeout(resolve, 50));

    const started = Date.now();
    const outcome = await closeNetworkServers({
      socketServer: closeViaServer(server),
      httpServer: server,
      timeoutMs: 200,
    });
    expect(outcome).toBe("forced");
    expect(server.listening).toBe(false);
    expect(Date.now() - started).toBeLessThan(5000);
  });
});
