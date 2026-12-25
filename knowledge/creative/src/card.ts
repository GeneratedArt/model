/** The method-card interface. Plain JSON on disk, closed on load: see `parseCard`. */
export const FAMILIES = [
  "fractals",
  "noise",
  "cellular-automata",
  "l-systems",
  "computational-geometry",
  "randomness",
  "simulation",
  "color",
  "canvas",
  "svg",
  "p5",
  "three",
  "webgl",
  "webgpu",
  "preservation",
] as const;
export type Family = (typeof FAMILIES)[number];

export const TARGETS = [
  "any",
  "canvas",
  "svg",
  "p5",
  "three",
  "webgl-glsl",
  "webgpu-wgsl",
] as const;
export type Target = (typeof TARGETS)[number];

/** How far a citation was checked. A listing confirms that a work exists, not what it says. */
export const CHECKS = ["listing", "package-source", "page-read"] as const;

export interface Source {
  readonly id: string;
  readonly title: string;
  readonly authors: string;
  readonly published: string;
  readonly version: string | null;
  readonly locator: string;
  /** Null when no DOI could be confirmed. */
  readonly doi: string | null;
  readonly rights: {
    /** `cite-only`: facts are cited, nothing was copied, and the terms were not needed. */
    readonly disposition: "cite-only" | "licensed";
    readonly licence: string | null;
  };
  readonly checked: {
    readonly on: string;
    readonly how: (typeof CHECKS)[number];
    /** What the check did not cover. */
    readonly open: string | null;
  };
}

export interface Card {
  readonly schema: "method-card/1";
  readonly id: string;
  readonly version: number;
  readonly date: string;
  readonly author: string;
  readonly title: string;
  readonly family: Family;
  readonly topics: {
    readonly mathematics: readonly string[];
    readonly graphics: readonly string[];
    readonly aesthetics: readonly string[];
    readonly preservation: readonly string[];
  };
  readonly history: string;
  readonly specification: string;
  readonly parameters: readonly { readonly name: string; readonly domain: string }[];
  readonly complexity: string;
  readonly precision: string;
  readonly expected: readonly string[];
  readonly failures: readonly string[];
  readonly limitations: readonly string[];
  readonly implementation: {
    /** `tested`: a local example passes an oracle here. `specified`: described, never run here. */
    readonly status: "tested" | "specified";
    readonly targets: readonly Target[];
  };
  /** Browser features the method needs, by key in `support.json`. */
  readonly needs: readonly string[];
  readonly sources: readonly {
    readonly id: string;
    /** `history` shows influence only. It never supports how the method works here. */
    readonly role: "history" | "definition" | "documentation" | "reference-values";
  }[];
  /** Statements that hold for some versions of a library only. */
  readonly versions: readonly {
    readonly library: string;
    readonly from: string;
    readonly before: string | null;
    readonly statement: string;
    readonly source: string;
  }[];
  readonly oracle: {
    readonly kind: "executable" | "procedure";
    readonly checks: string;
    /** Why a wrong implementation cannot agree with it by construction. */
    readonly independence: string;
    readonly counterexample: string;
  };
  readonly fixture: { readonly status: "proposed"; readonly description: string };
}

/** An independent judgement of one exact version of a card and its sources. */
export interface Review {
  readonly card: string;
  readonly digest: string;
  readonly reviewer: string;
  readonly verdict: "approved" | "disputed";
  readonly at: string;
  readonly note: string;
}

export interface Support {
  readonly source: string;
  readonly spec: string;
  /** First version with full support, per browser. Null means none known. */
  readonly full: Readonly<Record<Browser, string | null>>;
  readonly partial: Readonly<Record<Browser, string | null>>;
}
export const BROWSERS = ["chrome", "firefox", "safari"] as const;
export type Browser = (typeof BROWSERS)[number];

export class CardError extends Error {
  readonly path: string;
  constructor(path: string, problem: string) {
    super(`${path}: ${problem}`);
    this.path = path;
  }
}

type Check = (value: unknown, path: string) => void;
const fail = (path: string, problem: string): never => {
  throw new CardError(path, problem);
};
const text =
  (pattern = /\S/): Check =>
  (v, path) => {
    if (typeof v !== "string" || !pattern.test(v) || v !== v.trim()) fail(path, "not valid text");
  };
const oneOf =
  (allowed: readonly unknown[]): Check =>
  (v, path) => {
    if (!allowed.includes(v)) fail(path, "not an allowed value");
  };
const orNull =
  (check: Check): Check =>
  (v, path) => {
    if (v !== null) check(v, path);
  };
const list =
  (check: Check, min = 0): Check =>
  (v, path) => {
    if (!Array.isArray(v) || v.length < min) return fail(path, `needs a list of at least ${min}`);
    v.forEach((x, i) => {
      check(x, `${path}/${i}`);
    });
  };
const record =
  (fields: Readonly<Record<string, Check>>): Check =>
  (v, path) => {
    if (typeof v !== "object" || v === null || Array.isArray(v)) return fail(path, "not an object");
    const has = v as Record<string, unknown>;
    for (const key of Object.keys(has)) {
      if (!Object.hasOwn(fields, key)) fail(path, "has an unknown property");
    }
    for (const [key, check] of Object.entries(fields)) {
      if (!Object.hasOwn(has, key)) fail(`${path}/${key}`, "is missing");
      check(has[key], `${path}/${key}`);
    }
  };

const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const VERSION = /^\d+(?:\.\d+){0,2}$/;
const SHA = /^sha256:[0-9a-f]{64}$/;

const SOURCE = record({
  id: text(ID),
  title: text(),
  authors: text(),
  published: text(/^(?:\d{4}(?:-\d{2}(?:-\d{2})?)?|living)$/),
  version: orNull(text()),
  locator: text(/^(?:https:\/\/|npm:)\S+$/),
  doi: orNull(text(/^10\.\d{4,}\/\S+$/)),
  rights: record({
    disposition: oneOf(["cite-only", "licensed"]),
    licence: orNull(text()),
  }),
  checked: record({ on: text(DAY), how: oneOf(CHECKS), open: orNull(text()) }),
});
const CARD = record({
  schema: oneOf(["method-card/1"]),
  id: text(ID),
  version: (v, path) => {
    if (!Number.isSafeInteger(v) || (v as number) < 1) fail(path, "not a version");
  },
  date: text(DAY),
  author: text(),
  title: text(),
  family: oneOf(FAMILIES),
  topics: record({
    mathematics: list(text()),
    graphics: list(text()),
    aesthetics: list(text()),
    preservation: list(text()),
  }),
  history: text(),
  specification: text(),
  parameters: list(record({ name: text(), domain: text() }), 1),
  complexity: text(),
  precision: text(),
  expected: list(text(), 1),
  failures: list(text(), 1),
  limitations: list(text(), 1),
  implementation: record({
    status: oneOf(["tested", "specified"]),
    targets: list(oneOf(TARGETS), 1),
  }),
  needs: list(text(ID)),
  sources: list(
    record({
      id: text(ID),
      role: oneOf(["history", "definition", "documentation", "reference-values"]),
    }),
    1,
  ),
  versions: list(
    record({
      library: text(ID),
      from: text(VERSION),
      before: orNull(text(VERSION)),
      statement: text(),
      source: text(ID),
    }),
  ),
  oracle: record({
    kind: oneOf(["executable", "procedure"]),
    checks: text(),
    independence: text(),
    counterexample: text(),
  }),
  fixture: record({ status: oneOf(["proposed"]), description: text() }),
});
const REVIEW = record({
  card: text(ID),
  digest: text(SHA),
  reviewer: text(),
  verdict: oneOf(["approved", "disputed"]),
  at: text(DAY),
  note: text(),
});
const versionsOf: Check = record(
  Object.fromEntries(BROWSERS.map((b) => [b, orNull(text(VERSION))])),
);
const SUPPORT = record({
  source: text(ID),
  spec: text(/^https:\/\/\S+$/),
  full: versionsOf,
  partial: versionsOf,
});

export function parseSource(value: unknown): Source {
  SOURCE(value, "source");
  const s = value as Source;
  if ((s.rights.disposition === "licensed") !== (s.rights.licence !== null)) {
    fail("source/rights", "a licence is named exactly when the disposition is `licensed`");
  }
  return s;
}
export function parseCard(value: unknown): Card {
  CARD(value, "card");
  const c = value as Card;
  if ((c.implementation.status === "tested") !== (c.oracle.kind === "executable")) {
    fail("card/oracle", "a tested card has an executable oracle, and only a tested card");
  }
  if (c.sources.every((s) => s.role === "history")) {
    fail("card/sources", "history alone cannot support a method");
  }
  for (const [i, v] of c.versions.entries()) {
    if (!c.sources.some((s) => s.id === v.source)) {
      fail(`card/versions/${i}`, "names a source that the card does not list");
    }
    if (v.before !== null && compareVersions(v.from, v.before) >= 0) {
      fail(`card/versions/${i}`, "covers no version");
    }
  }
  return c;
}
export function parseReview(value: unknown): Review {
  REVIEW(value, "review");
  return value as Review;
}
export function parseSupport(value: unknown): Support {
  SUPPORT(value, "support");
  return value as Support;
}

export function compareVersions(a: string, b: string): number {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  for (let i = 0; i < 3; i += 1) {
    const d = (x?.[i] ?? 0) - (y?.[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}
