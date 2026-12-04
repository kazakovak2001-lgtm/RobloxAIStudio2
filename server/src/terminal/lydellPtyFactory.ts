/**
 * Real pty factory backed by `@lydell/node-pty` (prebuilt ConPTY/forkpty).
 * The native module is loaded lazily so a disabled terminal never touches it.
 *
 * Windows: the pty is created with `useConptyDll: true` (the ConPTY host that
 * ships inside the package). Without it, `kill()` forks a helper
 * (`conpty_console_list_agent`) that inherits the parent's `execArgv`; under
 * `node --watch` (our `npm run dev`) that helper answers with watch messages
 * instead of a process list, `message.consoleProcessList` is `undefined`, and
 * the resulting uncaught TypeError takes the whole backend down. The bundled
 * host path does not use that helper. Verified in a scratchpad reproduction:
 * under `node --watch` the default mode crashed on kill, `useConptyDll: true`
 * did not, and the process, its children and the ConPTY host were gone.
 */

import type { PtyFactory, PtyHandle } from "./ptyTypes";

export const createLydellPtyFactory = (): PtyFactory => async (options) => {
  const pty = await import("@lydell/node-pty");
  const term = pty.spawn(options.file, [...options.args], {
    name: "xterm-256color",
    cols: options.cols,
    rows: options.rows,
    cwd: options.cwd,
    env: options.env,
    ...(process.platform === "win32" ? { useConptyDll: true } : {}),
  });

  const handle: PtyHandle = {
    get pid() {
      return term.pid;
    },
    onData(listener) {
      term.onData(listener);
    },
    onExit(listener) {
      term.onExit((event) => listener(event));
    },
    write(data) {
      term.write(data);
    },
    resize(cols, rows) {
      term.resize(cols, rows);
    },
    kill() {
      term.kill();
    },
  };
  return handle;
};
