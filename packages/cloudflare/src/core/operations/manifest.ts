import { structuredDigest, type Sha256 } from "@generatedart/contracts";
import {
  compileSchema,
  ConnectorError,
  parseDescriptor,
  type Check,
  type OperationDescriptor,
  type Schema,
} from "../contracts/index.ts";
import type { DriftReport } from "./drift.ts";
import type { Selection } from "./selection.ts";
import { bindTransportContracts, type TransportPin } from "./transport-pin.ts";
import { operationKey, type UpstreamOperation, type UpstreamPin } from "./upstream.ts";

export interface Paging {
  /** Query parameter that names the page to read. */
  readonly parameter: string;
  /** Query parameter for the page size. Null when the provider has none. */
  readonly sizeParameter: string | null;
  /** The provider refuses a smaller page size. */
  readonly minPageSize: number;
  /** Where the answer holds the token of the next page. Null for numbered pages and for S3. */
  readonly nextAt: string | null;
}

/**
 * How a telemetry query is kept to its target. The provider answers for the whole account, so
 * the transport puts these filters around whatever a caller asks for.
 */
export interface Confinement {
  /** What a caller may set in `parameters`. */
  readonly parameters: readonly string[];
  readonly equals: Readonly<Record<string, string>>;
  /** The field that names the resource, and the provider ID it must have. */
  readonly targetKey: string;
  readonly targetId: string;
  readonly views: readonly string[];
}

export interface OperationBody {
  readonly contentType: string;
  /** What a caller may set. */
  readonly fields: readonly string[];
  /** What is always sent, whatever the caller sets. */
  readonly fixed: Readonly<Record<string, unknown>> | null;
  readonly confine?: Confinement;
}

export interface ManifestEntry {
  readonly descriptor: OperationDescriptor;
  /** Closed schema of the query parameters a caller may set. */
  readonly query: Schema;
  readonly paging: Paging | null;
  /** Items one call may return, if that is not the usual limit of the transport. */
  readonly maxItems?: number;
  /** Field of `result` that holds the list. Empty when `result` is the list itself. */
  readonly itemsAt: string;
  readonly body: OperationBody | null;
  /** The fixed query text of a GraphQL operation. Null for all others. */
  readonly document: string | null;
}

function freeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) Object.values(value).forEach(freeze);
  return Object.freeze(value);
}

/**
 * Names that the schema spells with the scope in front. The token of a customer carries the
 * name on the right, as the documentation writes it: "Zone, Zone, Read".
 */
const SPELLING: Readonly<Record<string, string>> = { "Zone Zone Read": "Zone Read" };

const problem = (id: string, what: string) => new TypeError(`${id}: ${what}`);

function paging({ id, list: isList, maxPageSize }: Selection, upstream: UpstreamOperation) {
  const has = (name: string) => upstream.parameters[name]?.in === "query";
  const answers = (name: string) => upstream.pageInfo.includes(name);
  const cursors = ["result_info.cursor", "result_info.cursors.after", "result.cursor"];
  const cursorAt = cursors.find(answers) ?? null;
  const token = "result_info.next_page_token";
  const tokenAt = answers(token) ? token : null;
  // Numbered pages come first because their answers also give a total to check against. DNS
  // records offer both ways, and return a cursor only to a caller who already sent one.
  const parameter =
    has("page") && (answers("result_info.page") || !has("cursor"))
      ? "page"
      : has("cursor") && cursorAt !== null
        ? "cursor"
        : has("page_token") && tokenAt !== null
          ? "page_token"
          : undefined;
  if (parameter === undefined && (has("page") || has("cursor") || has("page_token"))) {
    throw problem(id, "unknown pagination");
  }
  if (!isList) {
    if (parameter !== undefined) throw problem(id, "comes in pages but is not declared a list");
    return { mode: "single" as const, paging: null, maxPageSize: null };
  }
  if (parameter === undefined) return { mode: "unpaged" as const, paging: null, maxPageSize: null };
  const sizeParameter = ["per_page", "limit"].find(has) ?? null;
  const { minimum, maximum } =
    (sizeParameter === null ? null : upstream.parameters[sizeParameter]?.schema) ?? {};
  if (maxPageSize !== null && maximum !== undefined) {
    throw problem(id, "the provider names its own page size");
  }
  const mode = { cursor: "cursor", page_token: "token", page: "page" } as const;
  return {
    mode: mode[parameter],
    paging: {
      ...{ parameter, sizeParameter, minPageSize: typeof minimum === "number" ? minimum : 1 },
      nextAt: { cursor: cursorAt, page_token: tokenAt, page: null }[parameter],
    },
    maxPageSize: typeof maximum === "number" ? maximum : maxPageSize,
  };
}

function build(
  selection: Selection,
  upstream: UpstreamOperation,
  revision: string,
  drifted: readonly string[] | undefined,
): ManifestEntry {
  const { id, path, bodyFields, fixedBody, confine } = selection;
  const properties: Record<string, Schema> = {};
  const required: string[] = [];
  for (const name of selection.query) {
    const parameter = upstream.parameters[name];
    if (parameter?.in !== "query" || parameter.schema === null) {
      throw problem(id, `cannot offer the parameter ${name}`);
    }
    properties[name] =
      parameter.schema["type"] === "string" && parameter.schema["maxLength"] === undefined
        ? { ...parameter.schema, maxLength: 500 }
        : parameter.schema;
    if (parameter.required) required.push(name);
  }
  for (const [name, parameter] of Object.entries(upstream.parameters)) {
    if (parameter.required && !required.includes(name)) {
      throw problem(id, `the provider requires ${name}`);
    }
  }
  const unknown = [...bodyFields, ...Object.keys(fixedBody ?? {})].filter(
    (field) => !upstream.bodyFields.includes(field),
  );
  if (unknown.length > 0) throw problem(id, `the provider has no field ${unknown.join(", ")}`);
  if (bodyFields.some((field) => Object.hasOwn(fixedBody ?? {}, field))) {
    throw problem(id, "a fixed field cannot be set by a caller");
  }
  if (confine !== null && !["parameters", "view"].every((name) => bodyFields.includes(name))) {
    throw problem(id, "there is nothing to confine");
  }
  const sendsBody = fixedBody !== null || bodyFields.length > 0;
  if (sendsBody && upstream.contentType === null) throw problem(id, "the provider takes no body");

  if (selection.anyToken && upstream.permissions.length > 0) {
    throw problem(id, "the provider does ask for a permission");
  }
  const permissions = selection.anyToken
    ? ["(any active token)"]
    : upstream.permissions.map((name) => SPELLING[name] ?? name);
  // The HTTP verb says little: some reads are POST requests. The permissions say more.
  const canRead = permissions.some((name) => /\bread\b|any active token/i.test(name));
  if (selection.risk === "READ" && permissions.length > 0 && !canRead) {
    throw problem(id, "is declared a read, but the provider asks for write access");
  }
  const pages = paging(selection, upstream);
  const { maxItems } = selection;
  if (maxItems !== null && (pages.paging === null || pages.paging.sizeParameter !== null)) {
    throw problem(id, "only a list whose pages the provider sizes has its own limit");
  }
  const disabledReason = upstream.deprecated
    ? "the provider deprecated it"
    : drifted !== undefined
      ? `the provider schema changed: ${drifted.join(", ")}`
      : permissions.length === 0
        ? "the provider schema names no permission"
        : selection.disabled;
  return {
    descriptor: parseDescriptor({
      ...{ id, version: selection.version, transport: "rest", method: selection.method, path },
      scope: path.startsWith("/zones/")
        ? "zone"
        : path.startsWith("/accounts/")
          ? "account"
          : "none",
      ...{ targetKind: selection.targetKind, risk: selection.risk, dataClass: selection.dataClass },
      pagination: { mode: pages.mode, maxPageSize: pages.maxPageSize },
      permissionCandidates: permissions,
      entitlement: upstream.plans === null ? null : `plans: ${upstream.plans.join(", ")}`,
      ...{ sourceRevision: revision, disabledReason },
    }),
    query: { type: "object", additionalProperties: false, required, properties },
    paging: pages.paging,
    ...(maxItems === null ? {} : { maxItems }),
    itemsAt: selection.list ? upstream.itemsAt : "",
    body: sendsBody
      ? {
          ...{ contentType: upstream.contentType ?? "", fields: bodyFields, fixed: fixedBody },
          ...(confine === null ? {} : { confine }),
        }
      : null,
    document: null,
  };
}

/** The closed list of operations. It cannot be extended after it was built. */
export class OperationManifest {
  readonly #entries: ReadonlyMap<string, ManifestEntry>;
  readonly #queries = new Map<string, Check<Record<string, string | number | boolean>>>();
  /** Changes with any detail of any operation. Results and receipts name it. */
  readonly digest: Sha256;

  constructor(entries: readonly ManifestEntry[]) {
    const sorted = freeze(structuredClone(entries) as ManifestEntry[]).toSorted((a, b) =>
      a.descriptor.id < b.descriptor.id ? -1 : 1,
    );
    this.#entries = new Map(sorted.map((entry) => [entry.descriptor.id, entry]));
    if (this.#entries.size !== entries.length) throw new TypeError("an operation ID is used twice");
    for (const { descriptor, query, document } of sorted) {
      parseDescriptor(descriptor);
      if ((descriptor.transport === "graphql") !== (document !== null)) {
        throw problem(descriptor.id, "exactly the GraphQL operations have a document");
      }
      this.#queries.set(descriptor.id, compileSchema(query));
    }
    this.digest = structuredDigest("cloudflare-manifest/v1", sorted);
  }

  /** All operations, disabled ones too, in a fixed order. */
  list(): readonly ManifestEntry[] {
    return [...this.#entries.values()];
  }

  /** An operation that may run. Throws for an unknown or disabled one. */
  get(id: string): ManifestEntry {
    const entry = this.#entries.get(id);
    if (entry === undefined) throw new ConnectorError("invalid_request", "unknown operation");
    if (entry.descriptor.disabledReason !== null) {
      throw new ConnectorError("operation_disabled", `${id}: ${entry.descriptor.disabledReason}`);
    }
    return entry;
  }

  checkQuery(id: string, query: unknown): Readonly<Record<string, string | number | boolean>> {
    this.get(id);
    const check = this.#queries.get(id);
    if (check === undefined) throw new ConnectorError("invalid_request", "unknown operation");
    return check(query);
  }
}

/**
 * Joins the reviewed selections with the pinned schema. A selection the schema contradicts is
 * a programming error. `drift` turns off what changed. `extra` holds reviewed GraphQL and S3
 * operations, which the provider's OpenAPI document does not describe.
 */
export function createManifest(
  selections: readonly Selection[],
  pin: UpstreamPin,
  options: {
    drift?: DriftReport;
    extra?: readonly ManifestEntry[];
    transportPin?: TransportPin;
  } = {},
): OperationManifest {
  const { drift, extra = [], transportPin } = options;
  if (drift !== undefined && drift.pinnedRevision !== pin.revision) {
    throw new TypeError("the drift report is about another revision");
  }
  const entries = selections.map((selection) => {
    const key = operationKey(selection.method, selection.path);
    const upstream = pin.operations[key];
    if (upstream === undefined) throw problem(selection.id, "is not in the pinned schema");
    return build(selection, upstream, pin.revision, drift?.changed[key]);
  });
  return new OperationManifest([
    ...entries,
    ...(transportPin === undefined ? extra : bindTransportContracts(transportPin, extra)),
  ]);
}
