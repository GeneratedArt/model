// Loads the code under test and answers calls from the oracle, one JSON line each. The code can
// do what it likes in here, including answering by itself, but an answer is only ever data.
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { decode, encode } from "./wire.ts";

interface Call {
  id: number;
  name: string;
  args: unknown[][];
}
const write = process.stdout.write.bind(process.stdout);
const loaded = import(pathToFileURL(process.argv[2] ?? "").href) as Promise<
  Record<string, unknown>
>;
loaded.catch(() => undefined);

async function answer({ name, args }: Call): Promise<unknown> {
  let value: unknown = (await loaded)[name];
  // Each further list calls what the last call returned.
  for (const list of args) {
    if (typeof value !== "function") throw new Error("not a function");
    value = await (value as (...a: unknown[]) => unknown)(...list.map(decode));
  }
  return encode(value);
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const call = JSON.parse(line) as Call;
  answer(call).then(
    (value) => write(`${JSON.stringify({ id: call.id, value })}\n`),
    () => write(`${JSON.stringify({ id: call.id, threw: true })}\n`),
  );
});
