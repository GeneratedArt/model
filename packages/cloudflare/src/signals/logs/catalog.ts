/**
 * What a log line may become. The text itself is never returned or stored: it can hold
 * secrets, personal data, artist material or instructions aimed at a model. A line that fits
 * no category is `other`.
 *
 * A category is what the line says and not what happened. Anyone who can make the service log
 * a string can make a line fit.
 */
const RULES = [
  // "timeout" alone is also a setting or part of an address, so it has to have happened.
  [
    "render_timeout",
    /\b(?:navigation|render(?:ing)?|preview|page)\b.{0,60}\b(?:timed[ -]?out\b|time-?out(?: error)?\b(?: after \d|.{0,30}\b(?:exceeded|expired|reached)\b))/i,
  ],
  [
    "storage_write_failed",
    /\b(?:r2|bucket|object|storage)\b.{0,60}\b(?:put|write|upload)\b.{0,40}\bfail(?:ed|ures?|s)?\b(?!-)/i,
  ],
  ["queue_retry", /\b(?:retry|retrying|redeliver(?:y|ed)?)\b/i],
  ["memory_limit", /\bmemory limit\b|\bout of memory\b|\bheap\b/i],
  ["cpu_limit", /\bcpu (?:time )?limit\b/i],
  [
    "dependency_missing",
    /\b(?:cannot find module|could not resolve|module not found|gem not found|could not find gem)\b/i,
  ],
  ["config_invalid", /\binvalid (?:config|configuration|yaml|front matter)\b|\byaml syntax\b/i],
  ["type_or_syntax", /\b(?:syntaxerror|typeerror|syntax error|type error|error ts\d+)\b/i],
  ["permission_refused", /\b(?:permission denied|unauthorized|forbidden)\b/i],
  [
    "network_failure",
    /\b(?:econnreset|econnrefused|enotfound|connection (?:reset|refused|lost))\b/i,
  ],
  ["build_timeout", /\bbuild\b.{0,40}\b(?:exceeded|timed out|time limit)\b/i],
] as const satisfies readonly (readonly [string, RegExp])[];

export type LogCategory = (typeof RULES)[number][0] | "other";
export const LOG_CATEGORIES: readonly LogCategory[] = [...RULES.map(([name]) => name), "other"];

const LATE = "timed?[ -]?outs?|exceeded|expired|reached";
const FAILED = "fail(?:ed|ures?|s)?|errors?";
const isNothing = (fault: string) =>
  new RegExp(
    `\\b(?:${fault})["']?\\s*[:=]\\s*["']?(?:false\\b|(?:0|no|none|null)(?=["']?\\s*(?:$|[,;|)}\\]]|[\\w"']+\\s*[:=])))`,
    "gi",
  );
/** "never timed out" and "timedOut=false" report that all is well. */
const DENIED = [
  new RegExp(`\\b(?:no|not|never|without)(?: (?:yet|any|been|be))? (?:${FAILED}|${LATE})\\b`, "gi"),
  isNothing(LATE),
];
/** "failed: 0" and "failed=false". */
const FAILED_NOTHING = isNothing(FAILED);

const GOOD =
  "ok|passed|succeeded|successful|success|uploaded|stored|written|saved|done|finished|completed?";
const UNIT = "objects|files|items|images|records|rows|messages|parts|writes|uploads";
const AMOUNT = `ms|s|min|seconds?|minutes?|bytes|[kmg]b|total|skipped|retries|warnings?|${UNIT}`;
/** A field with such a name can report trouble, whatever its value looks like. */
const TELLING =
  "exit|code|status|reason|message|msg|detail|cause|result|outcome|state|drop|reject|crash|error|fail|" +
  "lost|abort|cancel|denied|refus|time-?out|miss|invalid|corrupt|kill";
const NAME = `(?![\\w.-]{0,40}(?:${TELLING}))[\\w.-]{1,40}`;
/** What may stand after a zero count: more counts, sizes and times, and fields such as `ok=12`. */
const HARMLESS = new RegExp(
  [
    `"${NAME}"\\s*:\\s*(?:"[^"]*"|\\[[^\\]{}]*\\]|(?=[[{]))`,
    `\\b(?:bucket|key|path|file|object|name|id|prefix|region)\\s*[:=]\\s*[^\\s,;]+`,
    `\\b(?!(?:${GOOD})["']?\\s*[:=]\\s*["']?false)${NAME}["']?\\s*[:=]\\s*["']?(?:\\d+(?:\\.\\d+)?|true|false|none|null|${GOOD})\\b`,
    // Also a telling name, when its value says that there was no trouble.
    `\\b(?!(?:${GOOD})["']?\\s*[:=])[\\w.-]{1,40}["']?\\s*[:=]\\s*["']?(?:0|false|none|null|${GOOD})\\b(?![.\\w])`,
    `\\b(?:http[ _-]?)?status(?:[ _-]?code)?\\W{0,4}[23]\\d\\d\\b`,
    `\\b0 (?:failed|failures|errors)\\b`,
    `\\bexit code (?:0\\b|\\d+ bytes\\b)`,
    `\\b\\d+(?:[.,]\\d+)* ?(?:${AMOUNT}|${GOOD})\\b`,
    `\\b(?:of|in|took|after) (?=\\d)`,
    `\\b(?:total|${GOOD})\\b`,
  ].join("|"),
  "gi",
);
const isQuiet = (rest: string): boolean =>
  /^[\s,;.|()[\]{}"':-]*$/.test(rest.replace(HARMLESS, " "));

/**
 * "0 failed" as a count. In "part 0 failed" the zero is a name, and nobody can list all names.
 * So it is a count only after and before something that says so. Everything else stays a failure:
 * a false alarm costs less than a hidden one. "0 timed out" is never read as good news.
 */
const NONE_FAILED = new RegExp(
  `(?<=^\\s*|[,;|(]\\s*|\\b(?:with|and|summary|results?|total|${GOOD}):?\\s+(?:- )?|` +
    `\\b(?:put|write|upload)s?:\\s*|\\b\\d+ (?:${UNIT})\\s+|` +
    `\\b(?:${GOOD})=\\d+\\s+)` +
    `0 (?:failed|failures|errors)\\b`,
  "gi",
);
/** With one of these beside it, "0 failed" or "failed: 0" is no good news either. */
const TROUBLE =
  /\b(?:errors?|time-?outs?|timed out|refused|reset|denied|unavailable|exceptions?|because|due to|aborted|lost|cancell?ed|unreachable|crash(?:ed)?|dropped|rejected|killed)\b(?!["']?\s*[:=]\s*["']?(?:0|false|none|null)\b)/i;

/** Then the line reports a failure, whatever it counts. */
const BAD_STATUS =
  /\b(?:http(?:\/\d(?:\.\d)?)?|status(?:[ _-]?code)?|response|(?<!\bexit )code)\W{0,4}[45]\d\d\b(?! ?(?:bytes|[km]b|ms)\b)/i;

/** Longer lines are cut before they are matched. */
const MAX_TEXT = 2000;

function withoutGoodNews(line: string): string {
  const rest = DENIED.reduce((text, denied) => text.replace(denied, " "), line);
  let left = rest;
  for (const zero of [FAILED_NOTHING, NONE_FAILED]) {
    const end = [...left.matchAll(zero)].map((found) => found.index + found[0].length)[0];
    // What follows the first zero count also covers what follows the others.
    if (end !== undefined && isQuiet(left.slice(end))) left = left.replace(zero, " ");
  }
  return TROUBLE.test(left) ? rest : left;
}

export function categorize(text: unknown): LogCategory {
  if (typeof text !== "string") return "other";
  const line = text.slice(0, MAX_TEXT);
  const head = BAD_STATUS.test(line) ? line : withoutGoodNews(line);
  return RULES.find(([, pattern]) => pattern.test(head))?.[0] ?? "other";
}

/** Lines about a failure, for a build log that has no levels. */
export const FAILURE_CATEGORIES = new Set<LogCategory>(
  LOG_CATEGORIES.filter((category) => category !== "other" && category !== "queue_retry"),
);
