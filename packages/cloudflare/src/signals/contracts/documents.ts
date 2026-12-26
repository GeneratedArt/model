import type { Schema } from "../../core/contracts/index.ts";
import type { ManifestEntry } from "../../core/operations/index.ts";
import type { SignalOperation } from "./operations.ts";

const INSTANT = {
  type: "string",
  pattern: "^\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z$",
};
/** What a caller may set. Provider IDs are missing: the transport takes them from the grant. */
const VARIABLES: Readonly<Record<string, Schema>> = {
  start: INSTANT,
  end: INSTANT,
  limit: { type: "integer", minimum: 1, maximum: 10_000 },
};

/** Entries for the `extra` list of `createManifest`, one per GraphQL operation. */
export function graphqlEntries(
  operations: readonly SignalOperation[],
  documents: Readonly<Record<string, string>>,
): readonly ManifestEntry[] {
  return operations
    .filter(({ descriptor }) => descriptor.transport === "graphql")
    .map(({ descriptor }): ManifestEntry => {
      const document = documents[descriptor.id];
      if (document === undefined) throw new TypeError(`${descriptor.id}: has no document`);
      const names = Object.keys(VARIABLES).filter((name) => document.includes(`$${name}:`));
      const query = {
        ...{ type: "object", additionalProperties: false, required: names },
        properties: Object.fromEntries(names.map((name) => [name, VARIABLES[name]])),
      };
      return { descriptor, query, paging: null, itemsAt: "", body: null, document };
    });
}
