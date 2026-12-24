import { canonicalize, isPlainObject, sha256, type Sha256 } from "@generatedart/contracts";
import type { Schema } from "../contracts/index.ts";

type Json = Record<string, unknown>;

/** What Cloudflare's OpenAPI document says about one operation, reduced to what we rely on. */
export interface UpstreamOperation {
  readonly operationId: string;
  readonly deprecated: boolean;
  /** Token permission groups, any one of which is enough. Empty when the schema names none. */
  readonly permissions: readonly string[];
  /** Plans that have it. Null when the schema does not say. */
  readonly plans: readonly string[] | null;
  /** Query and header parameters. Null marks a type that is too complex to check. */
  readonly parameters: Readonly<
    Record<string, { in: string; required: boolean; schema: Schema | null }>
  >;
  readonly contentType: string | null;
  readonly bodyFields: readonly string[];
  /** Field of `result` that holds the list. Empty when `result` is the list itself. */
  readonly itemsAt: string;
  /** Where an answer describes its paging, such as `result_info.cursors.after`. */
  readonly pageInfo: readonly string[];
  /** Other path templates that fit the same URL. The provider then documents it twice. */
  readonly overlaps: readonly string[];
  /** Of everything reachable from the request or response, without prose and examples. */
  readonly requestDigest: Sha256;
  readonly responseDigest: Sha256;
}

export interface UpstreamPin {
  readonly formatVersion: 1;
  readonly repository: string;
  readonly revision: string;
  readonly documentDigest: Sha256;
  /** Keyed by `METHOD /path`. */
  readonly operations: Readonly<Record<string, UpstreamOperation>>;
}

export const UPSTREAM_REPOSITORY = "cloudflare/api-schemas";

export const operationKey = (method: string, path: string): string => `${method} ${path}`;

const object = (value: unknown): Json => (isPlainObject(value) ? value : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const strings = (value: unknown): string[] =>
  list(value).filter((item): item is string => typeof item === "string");

const PROSE = new Set(["description", "summary", "title", "example", "examples"]);
/** Keywords whose keys are names chosen by the provider and not JSON Schema keywords. */
const NAMED = new Set(["properties", "patternProperties", "responses", "content", "headers"]);

export class UpstreamDocument {
  readonly #root: Json;
  readonly #paths: Json;
  readonly digest: Sha256;

  constructor(text: string) {
    const root: unknown = JSON.parse(text);
    this.#root = object(root);
    this.#paths = object(this.#root["paths"]);
    if (!/^3\./.test(String(this.#root["openapi"])) || Object.keys(this.#paths).length === 0) {
      throw new TypeError("not an OpenAPI 3 document");
    }
    this.digest = sha256(text);
  }

  #target(ref: string): unknown {
    if (!ref.startsWith("#/")) throw new TypeError("reference leaves the document");
    return ref
      .slice(2)
      .split("/")
      .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"))
      .reduce<unknown>((at, part) => object(at)[part], this.#root);
  }

  #resolve(value: unknown): Json {
    let at = object(value);
    for (let hops = 0; typeof at["$ref"] === "string"; hops += 1) {
      if (hops > 20) throw new TypeError("reference does not end");
      at = object(this.#target(at["$ref"]));
    }
    return at;
  }

  /** One digest over a part and everything it refers to. References stay names, so loops end. */
  #digest(part: unknown): Sha256 {
    const found = new Map<string, unknown>();
    const strip = (value: unknown, named: boolean): unknown => {
      if (Array.isArray(value)) return value.map((item) => strip(item, false));
      if (!isPlainObject(value)) return value;
      const ref = value["$ref"];
      if (!named && typeof ref === "string" && !found.has(ref)) {
        found.set(ref, null);
        found.set(ref, strip(this.#target(ref), false));
      }
      return Object.fromEntries(
        Object.entries(value)
          .filter(([key]) => named || !(PROSE.has(key) || key.startsWith("x-")))
          .map(([key, item]) => [key, strip(item, !named && NAMED.has(key))]),
      );
    };
    const body = strip(part, false) ?? null;
    return sha256(canonicalize({ body, references: Object.fromEntries(found) }));
  }

  /** The top-level field names of a body, over all of its variants. */
  #fields(schema: unknown, seen = new Set<Json>()): string[] {
    const at = this.#resolve(schema);
    if (seen.has(at)) return [];
    seen.add(at);
    const variants = ["allOf", "oneOf", "anyOf"].flatMap((key) => list(at[key]));
    return [
      ...Object.keys(object(at["properties"])),
      ...variants.flatMap((variant) => this.#fields(variant, seen)),
    ];
  }

  /** Every schema a property has, over all variants. */
  #properties(schema: unknown, name: string): Json[] {
    const seen = new Set<Json>();
    const found: Json[] = [];
    const visit = (part: unknown) => {
      const at = this.#resolve(part);
      if (seen.has(at)) return;
      seen.add(at);
      const own = object(at["properties"])[name];
      if (own !== undefined) found.push(this.#resolve(own));
      for (const key of ["allOf", "oneOf", "anyOf"]) list(at[key]).forEach(visit);
    };
    visit(schema);
    return found;
  }

  /**
   * The most specific schema of a property. Answers combine a general envelope with a
   * refinement, and the refinement comes last.
   */
  #property(schema: unknown, name: string): Json {
    const found = this.#properties(schema, name);
    const isSpecific = (one: Json) => one["type"] === "array" || this.#fields(one).length > 0;
    return found.findLast(isSpecific) ?? found[0] ?? {};
  }

  #itemsAt(result: Json): string {
    if (result["type"] === "array") return "";
    const lists = Object.entries(object(result["properties"])).filter(
      ([, field]) => this.#resolve(field)["type"] === "array",
    );
    return lists.length === 1 ? (lists[0]?.[0] ?? "") : "";
  }

  #pageInfo(answer: unknown, result: Json): string[] {
    const inResult = "cursor" in object(result["properties"]) ? ["result.cursor"] : [];
    const inInfo = this.#properties(answer, "result_info").flatMap((info) =>
      this.#fields(info).flatMap((name) => {
        const inner = this.#fields(this.#property(info, name));
        return (inner.length === 0 ? [""] : inner.map((one) => `.${one}`)).map(
          (rest) => `result_info.${name}${rest}`,
        );
      }),
    );
    return [...new Set([...inInfo, ...inResult])].sort();
  }

  #overlaps(method: string, path: string): string[] {
    const mine = path.split("/");
    const fits = (other: string) => {
      const parts = other.split("/");
      return (
        other !== path &&
        parts.length === mine.length &&
        parts.every((part, i) => part === mine[i] || part.startsWith("{"))
      );
    };
    return Object.keys(this.#paths)
      .filter((other) => fits(other) && method.toLowerCase() in object(this.#paths[other]))
      .sort();
  }

  /** Null when the document has no such operation. */
  operation(method: string, path: string): UpstreamOperation | null {
    const item = object(this.#paths[path]);
    const operation = item[method.toLowerCase()];
    if (!isPlainObject(operation)) return null;

    const all = [...list(item["parameters"]), ...list(operation["parameters"])];
    const parameters = Object.fromEntries(
      all
        .map((parameter) => this.#resolve(parameter))
        .filter((parameter) => parameter["in"] !== "path")
        .map((parameter) => [
          String(parameter["name"]),
          {
            in: String(parameter["in"]),
            required: parameter["required"] === true,
            schema: this.#simple(parameter["schema"]),
          },
        ]),
    );
    const contents = object(this.#resolve(operation["requestBody"])["content"]);
    const contentType = Object.keys(contents)[0] ?? null;
    const body = contentType === null ? null : object(contents[contentType])["schema"];
    const success = this.#resolve(object(operation["responses"])["200"]);
    const answer = object(object(success["content"])["application/json"])["schema"];
    const result = this.#property(answer, "result");
    const plans = operation["x-cfPlanAvailability"];
    const groups = strings(operation["x-api-token-group"]);
    return {
      operationId: String(operation["operationId"]),
      deprecated: operation["deprecated"] === true,
      permissions:
        groups.length > 0 ? groups : strings(object(operation["x-cfPermissionsRequired"])["enum"]),
      plans: isPlainObject(plans)
        ? Object.keys(plans)
            .filter((plan) => plans[plan] === true)
            .sort()
        : null,
      parameters,
      contentType,
      bodyFields: [...new Set(this.#fields(body))].sort(),
      itemsAt: this.#itemsAt(result),
      pageInfo: this.#pageInfo(answer, result),
      overlaps: this.#overlaps(method, path),
      requestDigest: this.#digest({ all, body: operation["requestBody"] ?? null }),
      responseDigest: this.#digest({ responses: operation["responses"] ?? null }),
    };
  }

  /** A parameter's type if it is a plain value, else null. */
  #simple(schema: unknown): Schema | null {
    const at = this.#resolve(schema);
    const type = at["type"];
    if (type !== "string" && type !== "integer" && type !== "number" && type !== "boolean") {
      return null;
    }
    const kept = ["enum", "minimum", "maximum", "minLength", "maxLength"].filter(
      (key) => at[key] !== undefined,
    );
    return { type, ...Object.fromEntries(kept.map((key) => [key, at[key]])) };
  }

  pin(revision: string, operations: readonly { method: string; path: string }[]): UpstreamPin {
    if (!/^[0-9a-f]{40}$/.test(revision)) throw new TypeError("the revision is a full commit SHA");
    const entries = operations.map(({ method, path }) => {
      const key = operationKey(method, path);
      const operation = this.operation(method, path);
      if (operation === null) throw new TypeError(`${key} is not in the document`);
      return [key, operation] as const;
    });
    return {
      formatVersion: 1,
      repository: UPSTREAM_REPOSITORY,
      revision,
      documentDigest: this.digest,
      operations: Object.fromEntries(entries.sort(([a], [b]) => (a < b ? -1 : 1))),
    };
  }
}
