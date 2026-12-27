import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import type { McpPeer } from "../../../src/qualification/contracts/index.ts";

/** Joins a server that reads and writes streams with the conformance suite, in one process. */
export function peerOf(
  serve: (stdin: PassThrough, stdout: PassThrough) => { close(): Promise<unknown> },
): McpPeer {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const host = serve(stdin, stdout);
  const ready: Record<string, unknown>[] = [];
  let wake = () => {};
  createInterface({ input: stdout }).on("line", (line) => {
    ready.push(JSON.parse(line) as Record<string, unknown>);
    wake();
  });
  return {
    send: (line) => void stdin.write(`${line}\n`),
    next: async () => {
      if (ready.length === 0) {
        await new Promise<void>((resolve) => {
          // Only a server that stays silent waits this long, and that is a finding.
          const timer = setTimeout(resolve, 2000);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
      return ready.shift() ?? null;
    },
    close: async () => {
      await host.close();
    },
  };
}
