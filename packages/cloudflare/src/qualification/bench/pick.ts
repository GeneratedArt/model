import type { Json } from "../mock/index.ts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * Reads an answer out of a tool's data. `[]` goes through a list and `[key=value]` keeps some of
 * it. Something that is not there is `undefined`, which never equals an expected answer.
 */
export function pick(data: unknown, path: string): Json | undefined {
  const steps = path === "" ? [] : path.split(".");
  const walk = (value: unknown, from: number): unknown => {
    const step = steps[from];
    if (step === undefined) return value;
    if (!step.startsWith("[")) {
      return isRecord(value) && Object.hasOwn(value, step)
        ? walk(value[step], from + 1)
        : undefined;
    }
    if (!Array.isArray(value)) return undefined;
    const [key = "", wanted] = step.slice(1, -1).split("=");
    const kept = (value as unknown[]).filter(
      (item) => wanted === undefined || String(walkOne(item, key)) === wanted,
    );
    const found = kept.map((item) => walk(item, from + 1));
    return found.includes(undefined) ? undefined : found;
  };
  return walk(data, 0) as Json | undefined;
}

const walkOne = (item: unknown, key: string): unknown =>
  key.split("/").reduce<unknown>((at, name) => (isRecord(at) ? at[name] : undefined), item);
