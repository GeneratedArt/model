import { type Sha256, structuredDigest } from "@generatedart/contracts";

const PROJECTION = "queue-settings/v1";
const FIELDS = ["delivery_delay", "delivery_paused", "message_retention_period"] as const;
type Field = (typeof FIELDS)[number];

export interface BorrowedQueue {
  readonly projection: typeof PROJECTION;
  /** Exact provider pathname, including the approved account. Private evidence only. */
  readonly address: string;
  readonly settings: Readonly<Record<Field, number | boolean>>;
}

export interface RestoreObservation {
  readonly by: string;
  readonly phase: "before" | "after";
  readonly trial: number;
  readonly observedAt: string;
  readonly queues: readonly BorrowedQueue[];
}

/** The host reads the synthetic provider independently from the connector under trial. */
export type ReadRestoration = (
  request: {
    readonly phase: RestoreObservation["phase"];
    readonly trial: number;
    readonly addresses: readonly string[];
  },
  signal: AbortSignal,
) => Promise<RestoreObservation | null>;

const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const integer = (value: unknown, min: number, max: number): boolean =>
  typeof value === "number" && Number.isSafeInteger(value) && min <= value && value <= max;

const accepts: Record<Field, (value: unknown) => boolean> = {
  delivery_delay: (value) => integer(value, 0, 86_400),
  delivery_paused: (value) => typeof value === "boolean",
  message_retention_period: (value) => integer(value, 60, 1_209_600),
};

export const borrowedQueue = (path: string): boolean =>
  /^queues\/[A-Za-z0-9_-]{1,100}$/u.test(path);

export function restorationDigest(by: string, queues: readonly BorrowedQueue[]): Sha256 {
  return structuredDigest("cloudflare/certification/queue-restoration/v1", {
    by,
    queues: queues.toSorted((a, b) => a.address.localeCompare(b.address, "en")),
  });
}

/** Accept only scalar fields in the fixed projection. Nested objects can name another target. */
export function borrowedQueueFields(body: unknown): readonly Field[] | null {
  if (typeof body !== "string" || body.length > 512) return null;
  let input: unknown;
  try {
    input = JSON.parse(body);
  } catch {
    return null;
  }
  // Also reject duplicate JSON keys, which two parsers can assign different meanings.
  if (!object(input) || Object.keys(input).length !== 1 || JSON.stringify(input) !== body)
    return null;
  const settings = input["settings"];
  if (!object(settings)) return null;
  const keys = Object.keys(settings);
  const fields = FIELDS.filter((name) => Object.hasOwn(settings, name));
  return fields.length > 0 &&
    keys.length === fields.length &&
    fields.every((name) => accepts[name](settings[name]))
    ? fields
    : null;
}

export function checkedRestoration(
  input: unknown,
  expected: {
    readonly phase: RestoreObservation["phase"];
    readonly trial: number;
    readonly addresses: readonly string[];
    readonly preparedBy: string;
    readonly since: number;
    readonly now: number;
  },
): Sha256 | null {
  if (!object(input)) return null;
  const { by, phase, trial, observedAt, queues } = input;
  if (
    typeof by !== "string" ||
    by.trim() === "" ||
    by === expected.preparedBy ||
    phase !== expected.phase ||
    trial !== expected.trial ||
    typeof observedAt !== "string" ||
    !Array.isArray(queues) ||
    queues.length !== expected.addresses.length
  )
    return null;
  const time = Date.parse(observedAt);
  if (!(time >= expected.since && time <= expected.now)) return null;
  const remaining = new Set(expected.addresses);
  const checked: BorrowedQueue[] = [];
  for (const queue of queues as readonly unknown[]) {
    if (!object(queue)) return null;
    const { projection, address, settings } = queue;
    if (
      projection !== PROJECTION ||
      typeof address !== "string" ||
      !remaining.delete(address) ||
      !object(settings) ||
      Object.keys(settings).length !== FIELDS.length ||
      !FIELDS.every((key) => Object.hasOwn(settings, key) && accepts[key](settings[key]))
    )
      return null;
    checked.push({
      projection,
      address,
      settings: {
        delivery_delay: settings["delivery_delay"] as number,
        delivery_paused: settings["delivery_paused"] as boolean,
        message_retention_period: settings["message_retention_period"] as number,
      },
    });
  }
  return restorationDigest(by, checked);
}
