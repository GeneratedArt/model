const STOP = new Set(
  `a an and any between are as at be been but by can could did do does doing for from get gets had has have how i if in into
  is it its just may me might my no not of off on once or our out over own shall should so some such than that the
  their them then there these they this those to too under until up us use used uses using was we were what when
  where which while who whom why will with would you your tell explain describe actually really already ever yet does our we ours someone somebody something anything everything else first new still find list give please happen
  happens there's many much long exactly currently repository repo code file files`.split(/\s+/),
);

/**
 * Everyday words, and what source code tends to call the same thing. General engineering
 * vocabulary only: no entry names a file or symbol of one project.
 */
const ALSO: Readonly<Record<string, string>> = {
  absent: "missing null undefined",
  allow: "permit role require",
  anonymous: "ip unauthenticated public",
  anybody: "public auth owner",
  approve: "approval approved",
  authenticate: "auth session",
  authentication: "auth session",
  authorization: "auth role",
  backfill: "from to block",
  behalf: "approve operator owner sender",
  biggest: "max",
  blank: "default optional empty",
  button: "disabled click",
  cancel: "abort revert",
  cap: "max limit",
  charge: "price fee",
  check: "verify validate require assert",
  clean: "delete remove",
  collection: "project contract",
  collector: "owner wallet",
  cut: "share bps",
  database: "d1 table sql",
  decimal: "unit bps",
  difference: "tolerance diff",
  dlq: "dead letter",
  docs: "readme",
  download: "fetch get",
  empty: "null default",
  endpoint: "route get post",
  expire: "ttl expires",
  export: "sync write",
  failure: "error fail",
  fee: "bps royalty",
  folder: "path cid dir",
  framing: "frame iframe ancestors",
  freeze: "lock final",
  highest: "max",
  id: "cid key",
  invalid: "error reject",
  job: "queue message",
  kill: "cancel abort",
  largest: "max",
  log: "audit console",
  logged: "session auth",
  login: "session auth",
  lowest: "min",
  malformed: "invalid default parse",
  marketplace: "approve operator transfer",
  maximum: "max",
  minimum: "min",
  minute: "window 60 cron",
  money: "wei value price amount",
  move: "transfer",
  notification: "message event",
  ownership: "owner require",
  payout: "release share transfer",
  percentage: "bps",
  permission: "role auth",
  picture: "image png",
  prevent: "require revert unique",
  privileged: "internal token admin",
  reproducible: "determinism deterministic hash",
  resale: "royalty secondary",
  reset: "clear delete",
  resolution: "width height res",
  retry: "retries attempts",
  run: "job schedule",
  safe: "revert require guard",
  schedule: "cron",
  scheduled: "cron",
  screenshot: "capture png",
  secondary: "royalty resale",
  secret: "env token",
  sell: "price mint",
  sign: "signature session auth",
  signal: "event message listener",
  signed: "session auth",
  signin: "session auth",
  size: "width height max",
  split: "share bps",
  start: "init setup",
  stay: "ttl expires",
  stop: "unique constraint require revert",
  store: "put insert write",
  supply: "max edition total",
  tamper: "signature verify hmac",
  throttle: "rate limit",
  throttling: "rate limit",
  thumbnail: "preview capture",
  timeout: "wait ms abort",
  tolerate: "tolerance",
  total: "count sum",
  twice: "unique duplicate conflict",
  unique: "constraint primary",
  unspecified: "default",
  upload: "put pin",
  visitor: "ip user",
  webhook: "signature event",
  website: "site page",
};

/** What a question is after often names itself only through its opening words. */
const FORMS: readonly (readonly [RegExp, readonly string[]])[] = [
  [/\bhow long\b/i, ["ttl", "timeout", "expires", "seconds", "ms"]],
  [/\bhow (?:many|much|big|large|often)\b/i, ["max", "size", "limit", "count"]],
  [/\bwho (?:can|may|is allowed)\b|\ballowed to\b/i, ["require", "role", "only"]],
];

export const PROBLEM =
  /\b(?:why|wrong|broken|break|breaks|fail|fails|failing|incompatib\w*|mismatch\w*|inconsisten\w*|conflict\w*|disagree\w*|problem\w*|issue|issues|bug|bugs|contradict\w*|prevent\w*|risk\w*)\b/i;

function stem(word: string): string {
  if (word.length > 5 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 5 && word.endsWith("ing"))
    return word.slice(0, -3).replace(/([^aeiou])\1$/, "$1");
  if (word.length > 4 && word.endsWith("ed"))
    return word.slice(0, -2).replace(/([^aeiou])\1$/, "$1");
  if (word.length > 4 && /(?:ss|sh|ch|x)es$/.test(word)) return word.slice(0, -2);
  if (word.length > 6 && /[^aeiou](?:er|or)s?$/.test(word)) return word.replace(/(?:er|or)s?$/, "");
  if (word.length > 3 && word.endsWith("s") && !/(?:ss|us|is)$/.test(word))
    return word.slice(0, -1);
  return word;
}
// `capture`, `captured` and `capturing` should meet.
const trim = (word: string): string => (word.length > 4 ? word.replace(/e$/, "") : word);

/** Splits identifiers, paths and prose into the same lower-case word stems. */
export function words(text: string): string[] {
  return (
    text
      .normalize("NFKC")
      .replace(/([\p{Ll}\d])(\p{Lu})/gu, "$1 $2")
      .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1 $2")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu)
      ?.map((w) => trim(stem(w))) ?? []
  );
}

const RELATED: ReadonlyMap<string, readonly string[]> = new Map(
  Object.entries(ALSO).map(([word, also]) => [words(word)[0] ?? word, words(also)]),
);

export interface Term {
  readonly word: string;
  /** Other names for the same idea. A match on one counts for less. */
  readonly also: readonly string[];
}

/** What a question is about, plus words suggested by how it is asked. */
export function terms(question: string): { terms: Term[]; form: string[] } {
  const raw = question.normalize("NFKC").match(/[\p{L}\p{N}_$'/.-]+/gu) ?? [];
  const plain = raw
    .map((w) => w.replace(/^[.'-]+|[.'-]+$/g, ""))
    .filter((w) => w !== "" && !STOP.has(w.toLowerCase()));
  // "Why does X fail" is about X. The complaint is dropped unless nothing else is left.
  const about = plain.filter((w) => !PROBLEM.test(w));
  const asked = [...new Set((about.length > 0 ? about : plain).flatMap(words))].filter(
    (w) => w.length > 1 || /\d/.test(w),
  );
  const form = FORMS.flatMap(([test, extra]) => (test.test(question) ? extra : [])).flatMap(words);
  return {
    terms: asked.map((word) => ({
      word,
      also: (RELATED.get(word) ?? []).filter((w) => !asked.includes(w)),
    })),
    form: [...new Set(form)].filter((w) => !asked.includes(w)),
  };
}
