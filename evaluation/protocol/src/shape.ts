import {
  canonicalize,
  ContractError,
  isPlainObject,
  type Sha256,
  structuredDigest,
} from "@generatedart/contracts";

/**
 * A small closed-object validator. The result schemas are written with it, so the runtime check and
 * the TypeScript type come from one definition. Unknown and absent properties both fail.
 */
export interface Shape<T> {
  check(value: unknown, path: string): T;
}
export type Infer<S> = S extends Shape<infer T> ? T : never;

export function fail(path: string, message: string): never {
  throw new ContractError("schema_violation", message, path);
}

export function str(pattern: RegExp, name = "string"): Shape<string> {
  return {
    check(value, path) {
      if (typeof value !== "string" || !pattern.test(value)) fail(path, `expected ${name}`);
      return value;
    },
  };
}

export function int(min: number, max: number = Number.MAX_SAFE_INTEGER): Shape<number> {
  return {
    check(value, path) {
      if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) {
        fail(path, `expected an integer from ${min} to ${max}`);
      }
      return value as number;
    },
  };
}

export function num(min: number, max: number): Shape<number> {
  return {
    check(value, path) {
      if (typeof value !== "number" || !(value >= min && value <= max)) {
        fail(path, `expected a number from ${min} to ${max}`);
      }
      return value;
    },
  };
}

export const bool: Shape<boolean> = {
  check(value, path) {
    if (typeof value !== "boolean") fail(path, "expected a boolean");
    return value;
  },
};

export function oneOf<const T extends string | number | boolean>(...values: T[]): Shape<T> {
  return {
    check(value, path) {
      if (!(values as unknown[]).includes(value)) fail(path, `expected ${values.join(" | ")}`);
      return value as T;
    },
  };
}

export function nullable<T>(shape: Shape<T>): Shape<T | null> {
  return { check: (value, path) => (value === null ? null : shape.check(value, path)) };
}

export function either<A, B>(a: Shape<A>, b: Shape<B>): Shape<A | B> {
  return {
    check(value, path) {
      try {
        return a.check(value, path);
      } catch {
        return b.check(value, path);
      }
    },
  };
}

export function list<T>(shape: Shape<T>, min = 0, max = 10_000): Shape<T[]> {
  return {
    check(value, path) {
      if (!Array.isArray(value) || value.length < min || value.length > max) {
        fail(path, `expected a list of ${min} to ${max}`);
      }
      return Array.from(value, (item: unknown, i) => shape.check(item, `${path}/${i}`));
    },
  };
}

export function obj<S extends Record<string, Shape<unknown>>>(
  shape: S,
): Shape<{ [K in keyof S]: Infer<S[K]> }> {
  return {
    check(value, path) {
      if (!isPlainObject(value)) fail(path, "expected an object");
      const out: Record<string, unknown> = {};
      for (const [key, inner] of Object.entries(shape)) {
        if (!Object.hasOwn(value, key)) fail(`${path}/${key}`, "property is required");
        out[key] = inner.check(value[key], `${path}/${key}`);
      }
      // The unknown key is not named, because it could be private.
      if (Object.keys(value).some((key) => !Object.hasOwn(shape, key))) {
        fail(path, "unknown property");
      }
      return out as { [K in keyof S]: Infer<S[K]> };
    },
  };
}

export const digest = str(/^sha256:[0-9a-f]{64}$/, "a sha256 digest");
export const revision = str(/^[0-9a-f]{40}$/, "a full commit SHA");
export const code = str(/^[a-z][a-z0-9_.-]{0,99}$/, "a lowercase code");
export const principal = str(/^[a-z0-9][a-z0-9_.-]{0,99}$/, "an opaque principal");
export const label = str(/^[A-Za-z0-9][A-Za-z0-9_.@/ :+-]{0,199}$/, "a short label");
export const count = int(0);
export const outcome = oneOf(
  "pass",
  "fail",
  "skip",
  "incomplete",
  "missing",
  "advisory",
  "blocked",
  "denied",
  "cancelled",
  "timeout",
);
export const evidenceClass = oneOf("synthetic", "observed");
export const timestamp: Shape<string> = {
  check(value, path) {
    const time = typeof value === "string" ? Date.parse(value) : NaN;
    if (Number.isNaN(time) || new Date(time).toISOString() !== value) {
      fail(path, "expected a UTC instant with milliseconds");
    }
    return value;
  },
};
export const subject = obj({
  repositoryId: int(1),
  repository: str(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "owner/name"),
  revision,
});

/** Fails when a key repeats. The message names the location and not the value. */
export function unique<T>(items: T[], key: (item: T) => string, path: string): void {
  const seen = new Set<string>();
  items.forEach((item, i) => {
    const k = key(item);
    if (seen.has(k)) throw new ContractError("semantic_violation", "duplicate", `${path}/${i}`);
    seen.add(k);
  });
}

/** A digested document kind: closed shape, extra rules, and a domain-separated digest. */
export interface DocumentKind<T extends { digest: string }> {
  seal(draft: Omit<T, "digest">): T;
  parse(value: unknown): T;
}

export function documentKind<T extends { digest: string }>(
  domain: string,
  shape: Shape<T>,
  rules: (value: T) => void = () => undefined,
): DocumentKind<T> {
  const compute = (value: object): Sha256 => {
    const body: Record<string, unknown> = { ...value };
    delete body["digest"];
    return structuredDigest(domain, body);
  };
  const parse = (value: unknown): T => {
    const parsed = shape.check(value, "");
    rules(parsed);
    if (compute(parsed) !== parsed.digest) {
      throw new ContractError("digest_mismatch", "content does not match its digest", "/digest");
    }
    return parsed;
  };
  return {
    seal: (draft) => parse({ ...draft, digest: compute(draft) }),
    parse,
  };
}

export { canonicalize };
