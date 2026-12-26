import { canonicalize, sha256, type Sha256, structuredDigest } from "@generatedart/contracts";
import {
  ConnectorError,
  type Context,
  type Json,
  type Placeholder,
  placeholderOf,
  type Provenance,
  refKey,
  type ResourceRef,
} from "../../core/contracts/index.ts";
import {
  type ChangePlanner,
  type Difference,
  FOREIGN,
  isObject,
  type Observation,
  type PlannerPorts,
  type PlanStep,
  stateDigest,
  type StoredPlan,
} from "../../change/planner/index.ts";
import { sanitize } from "../registry/index.ts";

export const VALUE = 200;
export const FIELDS = 500;
export const NOTES = 20;

// The planner names plans and states by hexadecimal digits. In an answer these look like an ID of
// the provider, and the last check hides such IDs. So a tool uses the same bytes in other letters.
const encoded = (prefix: string, hex: string) =>
  `${prefix}_${Buffer.from(hex, "hex").toString("base64url")}`;
function decoded(prefix: string, length: number, value: string): string {
  const hex = Buffer.from(value.slice(prefix.length + 1), "base64url").toString("hex");
  if (hex.length !== length || encoded(prefix, hex) !== value)
    throw new ConnectorError("invalid_request", `not a reference to a ${prefix}`);
  return hex;
}
const ABSENT = "state_does-not-exist";
export const planRefFor = (planRef: string): string => encoded("plan", planRef.slice(4));
export const planOf = (value: string) => `pln_${decoded("plan", 32, value)}`;
export const stateRefFor = (state: Sha256 | null) =>
  state === null ? ABSENT : encoded("state", state.slice(7));
export const stateOf = (value: string) =>
  value === ABSENT ? null : (`sha256:${decoded("state", 64, value)}` as const);
/** A finding is named by hexadecimal digits too. */
export const findingRefFor = (findingRef: string): string =>
  encoded("finding", findingRef.slice(4));
export const findingOf = (value: string) => `fnd_${decoded("finding", 32, value)}`;
/** What a tool calls a release. Whoever registers one gives this to the agent. */
export const artifactRefFor = (releaseRef: Sha256): string =>
  encoded("release", releaseRef.slice(7));
export const releaseOf = (value: string) => `sha256:${decoded("release", 64, value)}` as const;

/** What a host registers so that changes can be planned. Nothing here can carry one out. */
export interface ChangeHost extends Omit<PlannerPorts, "planMs"> {
  /** What an answer is labelled as before anything was read. */
  readonly evidenceClass: Provenance["evidenceClass"];
}

/**
 * Control characters, direction marks and others that nobody sees. The backslash is with them,
 * so that a text cannot look like one of these.
 */
const INVISIBLE = /[\\\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
/** Room for the note on what was cut. */
const NOTE = 48;

const WITHHELD = "(withheld)";

/** Makes text fit to be shown, and remembers what it had to leave out. */
export class Room {
  readonly missing = new Set<string>();
  evidenceClass: Provenance["evidenceClass"];

  constructor(evidenceClass: Provenance["evidenceClass"]) {
    this.evidenceClass = evidenceClass;
  }

  /** The look for secrets and IDs comes before the cut, because half of one is not recognised. */
  text(value: string, part: string, key = ""): string {
    // A value can be a secret only because of its name.
    const clean = sanitize({ [key]: value }) === null ? null : sanitize(value);
    if (clean === null || clean.hidden > 0) this.missing.add(part);
    if (clean === null) return WITHHELD;
    const visible = (clean.value as string).replace(
      INVISIBLE,
      (one) => `\\u{${one.codePointAt(0)?.toString(16) ?? ""}}`,
    );
    if (visible.length <= VALUE) return visible;
    this.missing.add(part);
    // Two long texts with the same beginning still look different.
    const start = visible.slice(0, VALUE - NOTE).replace(/[\ud800-\udbff]$/, "");
    return `${start}… (${visible.length} characters, ${sha256(visible).slice(0, 15)})`;
  }
  list<T>(items: readonly T[], most: number, part: string): readonly T[] {
    if (items.length > most) this.missing.add(part);
    return items.slice(0, most);
  }
  /** Like `list`, but the last row says what is left out. */
  rows<T>(items: readonly T[], part: string, rest: (count: number, digest: string) => T): T[] {
    if (items.length <= FIELDS) return [...items];
    const kept = this.list(items, FIELDS - 1, part);
    const digest = structuredDigest("cloudflare-rows/v1", items);
    return [...kept, rest(items.length - kept.length, digest)];
  }
}

/** An address with a password, or a key file. It can span what looks like several words. */
const SPANNING = /:\/\/[^/\s@]*:[^/\s@]+@|-----BEGIN/;
/**
 * How keys of known providers begin, and long codes without a gap. In capitals, SK_INDEX_NAME is
 * an ordinary name. The lengths are those of the reviewer.
 */
const CODE = new RegExp(
  [
    "(?<![A-Za-z0-9])(?:(?:sk|rk|whsec|gh[a-z]|github_pat|glpat|xox[a-z])[_-][\\w-]{11}",
    "pk_(?:live|test)_\\w{8}|A[KS]IA[A-Z0-9]{12}|eyJ[\\w-]{12})",
    "(?=[A-Za-z]*\\d)(?=\\d*[A-Za-z])[A-Za-z0-9]{24}",
  ].join("|"),
);
/**
 * Somebody can write a secret where a name belongs, and names come back in the answer. The
 * reviewer looks for that too. This does not rely on it.
 */
export function safe(room: Room, value: string, part: string): string {
  const clean = SPANNING.test(value)
    ? WITHHELD
    : value.replace(/[^\s/]+/g, (word) => (CODE.test(word) ? WITHHELD : word));
  if (clean !== value) room.missing.add(part);
  return room.text(clean, part);
}

const NONE = "(none)";
const HIDDEN = FOREIGN;
const UNREAD = "(could not be read)";
/** It is gone, or this caller has no name for it. */
const UNFOUND = "(not found)";
/** What the caller reads now is not the state that the plan started from. */
const UNCONFIRMED = "(not confirmed)";
const isJson = (text: string) => {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
};
/** A text that looks like another value, or like a word of this view, is in quotes. */
export const shown = (value: Json | undefined): string => {
  if (value === undefined) return NONE;
  if (typeof value !== "string") return JSON.stringify(value);
  const isOdd = value !== FOREIGN && (value.startsWith("(") || isJson(value));
  return isOdd ? JSON.stringify(value) : value;
};
/** The name that a value has. The place in a list is not one. */
export const nameIn = (path: string) => /([^/]*)(?:\/\d+)*$/.exec(path)?.[1] ?? "";
/** Every single value with its place, so that a long list is not one long text. */
export function leaves(value: Json, path: string): [path: string, value: Json][] {
  const inner = Array.isArray(value)
    ? value.map((one, i) => [String(i), one as Json] as const)
    : isObject(value)
      ? Object.entries(value)
      : [];
  if (inner.length === 0) return [[path, value]];
  return inner.flatMap(([key, one]) => leaves(one, `${path}/${key}`));
}

type Row = Record<"path" | "before" | "after", string>;
const isPlain = (value: Json): value is readonly (string | number)[] =>
  Array.isArray(value) && value.every((one) => typeof one === "string" || typeof one === "number");
/**
 * One row for each value, also for those that stay. An item that joins or leaves a list has
 * nothing on its other side. Its place is the new one, and for an item that leaves the old one.
 * If the order changes too, the rows go by position.
 */
function rowsOf({ path, before, after }: Difference): Row[] {
  if (isPlain(before) && isPlain(after)) {
    const at = (i: number) => `${path}/${i}`;
    const news = [...after.entries()];
    const stay = news.filter(([, one]) => before.includes(one));
    const old = before.filter((one) => after.includes(one));
    if (canonicalize(old) === canonicalize(stay.map(([, one]) => one))) {
      const places = stay.map(([i]) => i);
      return [
        ...before.map((one, i) =>
          after.includes(one)
            ? { path: at(places.shift() ?? i), before: shown(one), after: shown(one) }
            : { path: at(i), before: shown(one), after: NONE },
        ),
        ...news
          .filter(([, one]) => !before.includes(one))
          .map(([i, one]) => ({ path: at(i), before: NONE, after: shown(one) })),
      ];
    }
  }
  const [old, next] = [new Map(leaves(before, path)), new Map(leaves(after, path))];
  return [...new Set([...old.keys(), ...next.keys()])].map((at) => ({
    ...{ path: at, before: shown(old.get(at)) },
    after: shown(next.get(at)),
  }));
}

/**
 * How much of a step the caller may see: every name and value, all but the state before, or
 * nothing. The last two are nothing too: the provider did not answer, or had no such thing.
 */
type Sight = "all" | "after" | "hidden" | "unread" | "unfound";
/** What one caller may see of a plan. */
interface View {
  readonly steps: ReadonlyMap<string, Sight>;
  readonly affects: readonly ResourceRef[];
  readonly said: ReadonlySet<string>;
}

/** Everything that a call names, as far as it is a reference or an output of an observer. */
function placeholders(value: Json): Placeholder[] {
  const own = placeholderOf(value);
  if (own !== null) return [own];
  if (Array.isArray(value)) return value.flatMap((one) => placeholders(one as Json));
  return isObject(value) ? Object.values(value).flatMap(placeholders) : [];
}

const namesIn = (value: Json): string[] => {
  if (Array.isArray(value)) return value.flatMap((one) => namesIn(one as Json));
  if (!isObject(value)) return [];
  return Object.entries(value).flatMap(([key, one]) => [key, ...namesIn(one)]);
};

/**
 * A plan holds what its maker was allowed to see. Whoever made it under the grant of now sees it
 * whole. Anybody else sees a step only if their own grant leads to all it names and reads it.
 */
async function viewOf(
  { directory, journal }: ChangeHost,
  planner: ChangePlanner,
  context: Context,
  { plan }: StoredPlan,
  isOwn: boolean,
): Promise<View> {
  const { impact, recoveryLimits, recovers, intent } = plan;
  const makers = [plan, recovers === null ? plan : journal.load(plan.projectKey, recovers)?.plan];
  const isMaker = makers.every(
    (one) =>
      one?.requestedBy === context.principalId && one.grantRevision === makers[0]?.grantRevision,
  );
  if (isOwn && isMaker) {
    const all = new Map(plan.steps.map(({ id }) => [id, "all" as const]));
    const said = new Set([...impact.notes, ...recoveryLimits]);
    return { steps: all, affects: impact.affects, said };
  }
  const isGranted = (ref: ResourceRef) => directory.resolve(context, ref) !== null;
  /** Only a cancelled call ends all of it. */
  const tried = async <T>(work: () => Promise<T>): Promise<T | "hidden" | "unread"> => {
    try {
      return await work();
    } catch (error) {
      if (error instanceof ConnectorError && error.code === "cancelled") throw error;
      return error instanceof ConnectorError && error.code === "policy_denied"
        ? "hidden"
        : "unread";
    }
  };
  /** Many names of one step can come from the same reading. */
  const looks = new Map<string, Promise<Observation>>();
  const looked = (...[kind, observer, of]: [string, string, ResourceRef]) => {
    const key = canonicalize([kind, observer, refKey(of)]);
    const known = looks.get(key);
    if (known) return known;
    const look = planner.reader(context, planner.kind(kind)).look(observer, of);
    looks.set(key, look);
    return look;
  };
  const steps = new Map<string, Sight>();
  /** What an earlier step makes does not exist yet. Whoever sees that step has seen the name. */
  const made = new Set<string>();
  const madeBy = (...where: [kind: string, observer: string, of: string, name: string]) =>
    canonicalize(where);
  for (const step of plan.steps) {
    const { changeKind } = step;
    const sight = await tried(async (): Promise<Sight> => {
      for (const call of step.recovery === null ? [step] : [step, step.recovery]) {
        if (!isGranted(call.target)) return "hidden";
        for (const one of placeholders([call.params, call.body])) {
          if (!isGranted(one.of)) return "hidden";
          if (one.kind === "id") continue;
          if (made.has(madeBy(changeKind, one.observer, refKey(one.of), one.output))) continue;
          const { outputs = {} } = await looked(changeKind, one.observer, one.of);
          if (!Object.hasOwn(outputs, one.output)) return "unfound";
        }
      }
      const now = stateDigest((await looked(changeKind, step.observer, step.target)).state);
      // The way back names the state before. Without one, only the same state is a proof.
      const isSame = "digest" in step.before && step.before.digest === now;
      return step.recovery !== null || isSame ? "all" : "after";
    });
    steps.set(step.id, sight);
    if (sight === "all" || sight === "after")
      for (const name of namesIn(step.expected))
        made.add(madeBy(changeKind, step.observer, refKey(step.target), name));
  }
  const isWhole = [...steps.values()].every((sight) => sight === "all");
  // What a hidden step is about says what the step does, and so do the notes.
  const isOpen = [...steps.values()].every((sight) => sight === "all" || sight === "after");
  // A note can name what was read for it. So only what the caller's own reading leads to is shown.
  // The notes of a way back speak of its own steps.
  const said = await tried(async () => {
    if (!isOpen) return [];
    if (intent === null) return isWhole ? [...impact.notes, ...recoveryLimits] : [];
    const kind = planner.kind(intent.changeKind);
    const reader = planner.reader(context, kind);
    const before = await reader.observe(kind.baseline, intent.target);
    const draft = await kind.plan({
      ...{ target: intent.target, spec: intent.desiredSpec, before, reader },
    });
    return [...draft.impact.notes, ...draft.recoveryLimits];
  });
  const affects = isOpen ? impact.affects.filter(isGranted) : [];
  return { steps, affects, said: new Set(Array.isArray(said) ? said : []) };
}

export async function planData(
  ...[host, planner, context, stored, room]: [ChangeHost, ChangePlanner, Context, StoredPlan, Room]
) {
  const { plan, status } = stored;
  const revisions = async () => {
    const all: string[] = [];
    for (const { target } of plan.steps)
      all.push((await planner.authorize(context, target)).grantRevision);
    return all;
  };
  const held = await revisions();
  const isOwn = held.every((one) => one === plan.grantRevision);
  const view = await viewOf(host, planner, context, stored, isOwn);
  // The reading takes a while. What was allowed at its start may not be any more.
  if (canonicalize(await revisions()) !== canonicalize(held))
    throw new ConnectorError("policy_denied", "the grant changed meanwhile");
  if (plan.evidenceClass === "observed") room.evidenceClass = "observed";
  const notes = (all: readonly string[]) => {
    const visible = all.filter((note) => view.said.has(note));
    if (visible.length < all.length) room.missing.add("plan/notes");
    return room.list(visible, NOTES, "plan/notes").map((note) => room.text(note, "plan/notes"));
  };
  const differences = (step: PlanStep) => {
    const sight = view.steps.get(step.id);
    const isWhole = sight === "all";
    if (!isWhole) room.missing.add("plan/differences");
    if (!isWhole && sight !== "after") return [];
    const rows = step.differences.flatMap(rowsOf).map(({ path, before, after }) => ({
      path: room.text(path, "plan/paths"),
      before: isWhole ? room.text(before, "plan/values", nameIn(path)) : UNCONFIRMED,
      after: room.text(after, "plan/values", nameIn(path)),
    }));
    return room.rows(rows, "plan/differences", (count, digest) => ({
      ...{ path: "(more)", before: `${count} rows`, after: digest },
    }));
  };
  const summary = (step: PlanStep, text: string) => {
    const sight = view.steps.get(step.id);
    if (sight === "all" || sight === "after") return room.text(text, "plan/summaries");
    room.missing.add("plan/summaries");
    return { unread: UNREAD, unfound: UNFOUND, hidden: HIDDEN }[sight ?? "hidden"];
  };
  const affects = [...new Set(view.affects.map((one) => one.alias))];
  if (view.affects.length < plan.impact.affects.length) room.missing.add("plan/affects");
  return {
    ...{ planRef: planRefFor(stored.ref), planDigest: plan.digest },
    ...{ state: status, risk: plan.risk, expiresAt: plan.expiresAt },
    steps: plan.steps.map((step) => ({
      ...{ step: step.id, change: summary(step, step.summary), risk: step.risk },
      ...{ effect: step.recoverability, differences: differences(step) },
      recovery: step.recovery && summary(step, step.recovery.summary),
    })),
    affects: room.list(affects, 50, "plan/affects"),
    notes: notes(plan.impact.notes),
    recoveryLimits: notes(plan.recoveryLimits),
  };
}
