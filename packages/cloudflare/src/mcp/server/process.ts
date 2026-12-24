import { Writable } from "node:stream";
import type { Clock } from "../../core/contracts/index.ts";
import { type Log, logTo } from "./log.ts";
import { type HostOptions, serve } from "./stdio.ts";

export const systemClock: Clock = {
  now: () => Date.now(),
  after: (ms, run) => {
    // Longer delays overflow the timer and would run at once.
    const timer = setTimeout(run, Math.min(ms, 2_147_483_647));
    return () => {
      clearTimeout(timer);
    };
  },
};

/**
 * Keeps standard output for the protocol. Everything else that writes there, such as a stray
 * `console.log`, is dropped and counted, because its text may be private.
 */
function claimStdout(log: Log): Writable {
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.on("error", () => undefined);
  process.stdout.write = (_: unknown, second?: unknown, third?: unknown) => {
    log("stray_output");
    const done = typeof second === "function" ? second : third;
    if (typeof done === "function") process.nextTick(done);
    return true;
  };
  return new Writable({
    write(chunk: Buffer, _encoding, callback) {
      write(chunk, callback);
    },
  });
}

/** Turns this process into the server and ends it when the client goes or a signal arrives. */
export async function runProcess(
  build: (shared: { clock: Clock; log: Log }) => Pick<HostOptions, "connector" | "session">,
): Promise<void> {
  const clock = systemClock;
  const log = logTo(process.stderr, () => clock.now());
  const stdout = claimStdout(log);
  let host;
  try {
    host = serve({ ...build({ clock, log }), clock, log, stdin: process.stdin, stdout });
  } catch {
    log("launch_refused");
    process.exitCode = 2;
    process.stdin.destroy();
    return;
  }
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
    process.once(signal, () => void host.close());
  log("started");
  const clean = await host.done;
  log("stopped", { clean: String(clean) });
  // A call that ignored its signal could keep the process alive.
  process.exit(clean ? 0 : 1);
}
