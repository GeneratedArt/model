import { readFileSync } from "node:fs";
import { isPlainObject, structuredDigest } from "@generatedart/contracts";
import type { ManifestEntry } from "./manifest.ts";

/** Exact operation contracts outside the REST OpenAPI snapshot. */
export interface TransportPin {
  readonly version: 1;
  readonly entries: Readonly<Record<string, string>>;
}

const digest = (entry: ManifestEntry) =>
  structuredDigest("cloudflare-transport-contract/v1", entry);

/** Report exact contract drift even when a transport is currently disabled for permissions. */
export function transportDrift(pin: TransportPin, entries: readonly ManifestEntry[]) {
  if (
    (pin.version as unknown) !== 1 ||
    !isPlainObject(pin.entries) ||
    !Object.values(pin.entries).every((hash) => /^sha256:[0-9a-f]{64}$/.test(hash))
  )
    throw new TypeError("invalid transport contract pin");
  const current = new Map<string, string>();
  for (const entry of entries) {
    const { id, transport } = entry.descriptor;
    if ((transport !== "graphql" && transport !== "s3") || current.has(id))
      throw new TypeError("invalid transport contract entry");
    current.set(id, digest(entry));
  }
  const names = new Set([...Object.keys(pin.entries), ...current.keys()]);
  return [...names].sort().map((id) => {
    const previous = Object.hasOwn(pin.entries, id) ? (pin.entries[id] ?? null) : null;
    const candidate = current.get(id) ?? null;
    const status =
      previous === null
        ? "unreviewed"
        : candidate === null
          ? "missing"
          : previous === candidate
            ? "matched"
            : "changed";
    return { id, status, previous, candidate } as const;
  });
}

/** Any extra absent from the trusted pin, or differing from it, remains registered but disabled. */
export function bindTransportContracts(pin: TransportPin, entries: readonly ManifestEntry[]) {
  const states = new Map(transportDrift(pin, entries).map((row) => [row.id, row.status]));
  return entries.map((entry) =>
    states.get(entry.descriptor.id) === "matched"
      ? entry
      : {
          ...entry,
          descriptor: {
            ...entry.descriptor,
            disabledReason:
              states.get(entry.descriptor.id) === "unreviewed"
                ? "transport contract has no reviewed pin"
                : "transport contract differs from its reviewed pin",
          },
        },
  );
}

const reviewed = JSON.parse(
  readFileSync(new URL("./transport-pin.v1.json", import.meta.url), "utf8"),
) as TransportPin;
export const REVIEWED_TRANSPORTS: TransportPin = Object.freeze({
  ...reviewed,
  entries: Object.freeze(reviewed.entries),
});
