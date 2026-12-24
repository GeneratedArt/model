// Copied beside an oracle's tests, which import it as "./subject.ts".
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { after } from "node:test";
import { fileURLToPath } from "node:url";
import { type Data, decode, encode } from "./wire.ts";

const MAX_LINE = 4 * 1024 * 1024;

export interface SubjectModule {
  /** Calls an export. A further list of arguments calls what the last call returned. */
  call(name: string, ...args: Data[][]): Promise<Data>;
}

/**
 * Opens a file of the code under test in a process of its own. That process may read the subject
 * and nothing else: no writing, no child processes, no native code, no other process's files. So
 * it cannot write into the test results, which this process prints.
 */
export function openSubject(path: string): SubjectModule {
  const given = process.env["GART_SUBJECT"];
  if (given === undefined) throw new Error("GART_SUBJECT is missing");
  const root = realpathSync(given);
  const kit = realpathSync(dirname(fileURLToPath(import.meta.url)));
  const child = spawn(
    process.execPath,
    [
      "--disable-warning=ExperimentalWarning",
      "--permission",
      "--disable-sigusr1",
      `--allow-fs-read=${root}${sep}`,
      `--allow-fs-read=${join(kit, "host.ts")}`,
      `--allow-fs-read=${join(kit, "wire.ts")}`,
      join(kit, "host.ts"),
      join(root, path),
    ],
    { cwd: root, env: {}, stdio: ["pipe", "pipe", "ignore"] },
  );
  const waiting = new Map<number, { resolve: (v: Data) => void; reject: (e: Error) => void }>();
  let next = 0;
  let ended = false;
  const end = () => {
    ended = true;
    child.kill("SIGKILL");
    for (const { reject } of waiting.values()) reject(new Error("the subject ended"));
    waiting.clear();
  };
  child.on("error", end);
  child.on("close", end);
  child.stdin.on("error", end);
  after(end);

  const receive = (line: string) => {
    const got = JSON.parse(line) as { id: number; value?: unknown; threw?: boolean };
    const caller = waiting.get(got.id);
    if (caller === undefined) return;
    waiting.delete(got.id);
    if (got.threw === true || !Object.hasOwn(got, "value")) {
      caller.reject(new Error("the subject threw, or returned something that is not data"));
    } else caller.resolve(decode(got.value));
  };
  let buffered = "";
  child.stdout.setEncoding("utf8").on("data", (text: string) => {
    const lines = (buffered + text).split("\n");
    buffered = lines.pop() ?? "";
    try {
      if (buffered.length > MAX_LINE) throw new Error("the answer is too long");
      lines.forEach(receive);
    } catch {
      // Not our format: the code under test wrote to the pipe itself.
      end();
    }
  });

  return {
    call: (name, ...args) =>
      new Promise((resolve, reject) => {
        if (ended) {
          reject(new Error("the subject ended"));
          return;
        }
        next += 1;
        waiting.set(next, { resolve, reject });
        const encoded = args.map((list) => list.map(encode));
        child.stdin.write(`${JSON.stringify({ id: next, name, args: encoded })}\n`);
      }),
  };
}
