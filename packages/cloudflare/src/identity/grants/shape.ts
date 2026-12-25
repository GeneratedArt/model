import { ENVIRONMENTS, isAlias, RESOURCE_KINDS } from "../../core/contracts/index.ts";

/** Strict parsing. Unknown fields fail, and the result is a frozen copy the caller cannot change. */
export class ShapeError extends Error {
  override readonly name = "ShapeError";
  readonly path: string;
  /** Names the rule and the place, never the value. */
  constructor(rule: string, path: string) {
    super(`${rule} at ${path === "" ? "/" : path}`);
    this.path = path;
  }
}

export type Parser<T> = (value: unknown, path?: string) => T;
export type Parsed<P> = P extends Parser<infer T> ? T : never;

export function text(pattern: RegExp): Parser<string> {
  return (value, path = "") => {
    if (typeof value !== "string" || !pattern.test(value)) throw new ShapeError("bad text", path);
    return value;
  };
}

/** The shared rule for aliases, which also refuses what looks like a provider ID. */
export const alias: Parser<string> = (value, path = "") => {
  if (!isAlias(value)) throw new ShapeError("not an alias", path);
  return value;
};
export const projectKey = text(/^[a-z][a-z0-9-]{0,62}$/);
export const principal = text(/^[a-z][a-z0-9:_-]{0,126}$/);
export const toolName = text(/^[a-z][a-z0-9_]{0,63}$/);
export const operationName = text(/^(?=.{3,80}$)[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,4}$/);
export const digest = text(/^sha256:[0-9a-f]{64}$/);
/** A provider's ID as it stands in a URL. It cannot leave its path segment. */
export const providerId = text(/^[A-Za-z0-9](?:[A-Za-z0-9_-]|\.(?!\.)){0,127}$/);

export const instant: Parser<string> = (value, path = "") => {
  const ok =
    typeof value === "string" &&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) &&
    !Number.isNaN(Date.parse(value)) &&
    new Date(value).toISOString() === value;
  if (!ok) throw new ShapeError("not a UTC time with milliseconds", path);
  return value;
};

export const flag: Parser<boolean> = (value, path = "") => {
  if (typeof value !== "boolean") throw new ShapeError("not true or false", path);
  return value;
};

export function integer(min: number, max: number): Parser<number> {
  return (value, path = "") => {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
      throw new ShapeError("not an integer in range", path);
    }
    return value;
  };
}

export function oneOf<const T extends string>(allowed: readonly T[]): Parser<T> {
  return (value, path = "") => {
    const found = allowed.find((item) => item === value);
    if (found === undefined) throw new ShapeError("not an allowed value", path);
    return found;
  };
}

export function nullable<T>(inner: Parser<T>): Parser<T | null> {
  return (value, path = "") => (value === null ? null : inner(value, path));
}

export function list<T>(inner: Parser<T>, max: number): Parser<readonly T[]> {
  return (value, path = "") => {
    if (!Array.isArray(value) || value.length > max) throw new ShapeError("bad list", path);
    return Object.freeze(Array.from(value, (item: unknown, i) => inner(item, `${path}/${i}`)));
  };
}

export function object<const F extends Readonly<Record<string, Parser<unknown>>>>(
  fields: F,
): Parser<{ readonly [K in keyof F]: Parsed<F[K]> }> {
  return (value, path = "") => {
    const proto: unknown =
      typeof value === "object" && value !== null ? Object.getPrototypeOf(value) : undefined;
    if (proto !== Object.prototype && proto !== null) throw new ShapeError("not an object", path);
    const given = value as Record<string, unknown>;
    // The field name is not repeated, because it can be private too.
    if (Reflect.ownKeys(given).some((k) => typeof k !== "string" || !Object.hasOwn(fields, k))) {
      throw new ShapeError("unknown field", path);
    }
    const out: Record<string, unknown> = {};
    for (const [key, parse] of Object.entries(fields)) {
      if (!Object.hasOwn(given, key)) throw new ShapeError("missing field", `${path}/${key}`);
      out[key] = parse(given[key], `${path}/${key}`);
    }
    return Object.freeze(out) as { readonly [K in keyof F]: Parsed<F[K]> };
  };
}

export const environment = oneOf(ENVIRONMENTS);
export const resourceRef = object({
  kind: oneOf(RESOURCE_KINDS),
  alias,
  scopeAlias: alias,
  environment,
});
