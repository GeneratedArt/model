import {
  type AliasDirectory,
  type Authorizer,
  type Clock,
  ConnectorError,
  type Context,
  fail,
  partial,
  type Provenance,
  refKey,
  type ResourceRef,
  type Schema,
  succeed,
} from "../../core/contracts/index.ts";
import {
  type ConfigReview,
  ConfigReviewer,
  type ConfigSource,
  type IacStore,
  type Problem,
  REVIEW_OPERATIONS,
  type ReviewPorts,
} from "../../change/iac/index.ts";
import {
  alias,
  digest,
  list,
  object,
  oneOf,
  orNull,
  ref,
  text,
} from "../registry/catalogue/build.ts";
import type { Adapter, ToolDescriptor } from "../registry/index.ts";
import { Room, safe, VALUE } from "./plan-view.ts";

/** What a host registers so that Wrangler files can be checked. Nothing here can apply one. */
export interface ConfigurationHost extends Pick<ReviewPorts, "zones" | "pinned"> {
  readonly store: Pick<IacStore, "config" | "bytes">;
  readonly directory: AliasDirectory;
  readonly authorizer: Authorizer;
  readonly clock: Pick<Clock, "now">;
  readonly evidenceClass: Provenance["evidenceClass"];
}

const TOOL = "validate_configuration";
export const CONFIGURATION_TOOL_IDS: readonly string[] = [TOOL];
const MOST = 200;
const INPUT = object({ configRef: ref, workerAlias: alias, scopeAlias: alias });
const OUTPUT: Schema = object({
  ...{ configRef: ref, workerAlias: alias, scopeAlias: alias },
  result: oneOf("valid", "invalid", "unknown"),
  ...{ sourceDigest: digest, lockDigest: digest, reviewDigest: orNull(digest) },
  bindings: list(object({ name: text(VALUE), type: text(40), alias: orNull(text(VALUE)) }), MOST),
  diagnostics: list(
    object({ level: oneOf("error", "warning"), at: text(VALUE), what: text(VALUE) }),
    MOST,
  ),
});

/** The catalogue with this tool as it is. Risk, scope and approval stay as they were. */
export function withConfigurations(catalogue: readonly ToolDescriptor[]): ToolDescriptor[] {
  if (!catalogue.some(({ id }) => id === TOOL))
    throw new TypeError(`${TOOL} is not in the catalogue`);
  return catalogue.map((draft): ToolDescriptor =>
    draft.id === TOOL
      ? { ...draft, version: draft.version + 1, inputSchema: INPUT, outputSchema: OUTPUT }
      : draft,
  );
}

/** They lead to something, and no alias says to what. So nobody knows whether it is granted. */
const UNRESOLVED: readonly string[] = ["queue", "durable_object_namespace"];

interface Input {
  readonly configRef: string;
  readonly workerAlias: string;
  readonly scopeAlias: string;
}

/** Checks a registered file. It reads what the host stored and sends nothing. */
export function configurationAdapters(
  host: ConfigurationHost,
): (id: string) => Adapter | undefined {
  /** The review, or what is wrong with a file that cannot be read at all. */
  const review = async (context: Context, configRef: string, worker: ResourceRef) => {
    const seen: { source: ConfigSource | null; isRead: boolean } = { source: null, isRead: false };
    const reviewer = new ConfigReviewer({
      ...host,
      store: {
        // A file of another Worker gets the same answer as one that does not exist.
        config: async (name) => {
          const found = await host.store.config(name);
          const isIts = found !== null && refKey(found.worker) === refKey(worker);
          return isIts ? (seen.source = structuredClone(found)) : null;
        },
        bytes: (wanted) => {
          const bytes = host.store.bytes(wanted);
          seen.isRead = true;
          return bytes;
        },
        plan: () => Promise.resolve(null),
        deployed: () => Promise.resolve(null),
      },
    });
    let found: ConfigReview | string;
    try {
      found = await reviewer.validate(context, configRef);
    } catch (error) {
      // From here on, only the text itself can be an invalid request.
      const isText =
        error instanceof ConnectorError && error.code === "invalid_request" && seen.isRead;
      if (!isText) throw error;
      found = error.reason;
    }
    return { found, source: seen.source };
  };

  const run = async (context: Context, input: Input, room: Room) => {
    const { configRef, workerAlias, scopeAlias } = input;
    const { environment } = context;
    const worker: ResourceRef = { kind: "worker", alias: workerAlias, scopeAlias, environment };
    const revision = () => host.directory.resolve(context, worker)?.grantRevision ?? null;
    const before = revision();
    const { found, source } = await review(context, configRef, worker);
    // The review names what the grant held then.
    if (before === null || revision() !== before)
      throw new ConnectorError("policy_denied", "not_granted");
    if (source === null) throw new ConnectorError("policy_denied", "not_granted");
    const isReadable = typeof found !== "string";
    const problems: readonly Problem[] = isReadable ? found.problems : [{ at: "/", what: found }];
    const bindings = isReadable ? found.bindings : [];
    const unresolved = bindings.filter(({ type }) => UNRESOLVED.includes(type));
    if (unresolved.length > 0) room.missing.add("bindings: not_resolved");
    if (!isReadable) room.missing.add("file: not_readable");
    const say = (level: "error" | "warning", some: readonly Problem[]) =>
      some.map(({ at, what }) => ({ level, at, what }));
    // Errors come first, so that a long list loses the warnings.
    const all = [...say("error", problems), ...say("warning", isReadable ? found.warnings : [])];
    return {
      ...{ configRef, workerAlias, scopeAlias },
      result: problems.length > 0 ? "invalid" : unresolved.length > 0 ? "unknown" : "valid",
      ...{ sourceDigest: source.digest, lockDigest: source.lockDigest },
      reviewDigest: isReadable ? found.digest : null,
      bindings: room.list(bindings, MOST, "bindings").map(({ name, type, alias: bound }) => ({
        ...{ name: safe(room, name, "bindings"), type },
        alias: bound === null ? null : room.text(bound, "bindings"),
      })),
      diagnostics: room.list(all, MOST, "diagnostics").map(({ level, at, what }) => ({
        ...{ level, at: safe(room, at, "diagnostics"), what: safe(room, what, "diagnostics") },
      })),
    };
  };

  return (toolId) => {
    if (toolId !== TOOL) return undefined;
    return async ({ context, input }) => {
      const room = new Room(host.evidenceClass);
      const provenance = (missing: readonly string[]): Provenance => ({
        ...{ operationId: REVIEW_OPERATIONS.validate.id, operationVersion: 1 },
        ...{ manifestDigest: null, evidenceClass: host.evidenceClass, requests: 0 },
        ...{ observedAt: new Date(host.clock.now()).toISOString(), providerRequestId: null },
        coverage: { complete: missing.length === 0, items: null, pages: null, missing },
      });
      try {
        const data = await run(context, input as unknown as Input, room);
        const missing = [...room.missing].sort();
        if (missing.length === 0) return succeed(data, provenance([]));
        return partial(data, provenance(missing), "not_resolved");
      } catch (error) {
        return fail(error, provenance(["result"]));
      }
    };
  };
}
