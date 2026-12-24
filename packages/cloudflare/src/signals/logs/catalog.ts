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

const FAULT = "(?:fail(?:ed|ures?|s)?|errors?|timed?[ -]?outs?|exceeded|expired|reached)";
const NUMBERED =
  "attempt|batch|chunk|file|id|index|item|job|no|number|object|page|part|request|retry|shard|try|upload|worker";
/** "0 failed", "never timed out", "failed: 0" and "timedOut=false" report that all is well. */
const DENIED = [
  new RegExp(`\\b(?:no|not|never|without)(?: (?:yet|any|been|be))? ${FAULT}\\b`, "gi"),
  // A count, unless the word before says that it is a number, as in "attempt 0 failed", or a
  // reason follows, as in "0 failed: network error".
  new RegExp(`(?<!\\b(?:${NUMBERED})\\s*[#:=]?\\s*)\\b0 ${FAULT}\\b(?!\\s*:\\s*\\w)`, "gi"),
  new RegExp(
    `\\b${FAULT}["']?\\s*[:=]\\s*["']?(?:false\\b|(?:0|no|none|null)(?=["']?\\s*(?:$|[,;|)}\\]]|[\\w"']+\\s*[:=])))`,
    "gi",
  ),
];

/** Then the line reports a failure, whatever it counts. */
const BAD_STATUS =
  /\b(?:http|status(?:[ _-]?code)?|(?<!\bexit )code)\W{0,4}[45]\d\d\b(?! ?(?:bytes|[km]b|ms)\b)/i;

/** Longer lines are cut before they are matched. */
const MAX_TEXT = 2000;

export function categorize(text: unknown): LogCategory {
  if (typeof text !== "string") return "other";
  const line = text.slice(0, MAX_TEXT);
  const head = BAD_STATUS.test(line)
    ? line
    : DENIED.reduce((rest, denied) => rest.replace(denied, " "), line);
  return RULES.find(([, pattern]) => pattern.test(head))?.[0] ?? "other";
}

/** Lines about a failure, for a build log that has no levels. */
export const FAILURE_CATEGORIES = new Set<LogCategory>(
  LOG_CATEGORIES.filter((category) => category !== "other" && category !== "queue_retry"),
);
