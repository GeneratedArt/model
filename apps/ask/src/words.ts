const STOP = new Set(
  `a an and any between are as at be been but by can could did do does doing for from get gets had has have how i if in into
  is it its just may me might my no not of off on once or our out over own shall should so some such than that the
  their them then there these they this those to too under until up us use used uses using was we were what when
  where which while who whom why will with would you your tell show explain describe find list give please happen
  happens there's many much long exactly currently repository repo code file files`.split(/\s+/),
);

/** Everyday words for things that source code names differently. */
const ALSO: Readonly<Record<string, readonly string[]>> = {
  dlq: ["dead", "letter"],
  login: ["auth", "session"],
  signin: ["auth", "session"],
  authenticate: ["auth", "session"],
  authentication: ["auth", "session"],
  authorization: ["auth", "role"],
  permission: ["role", "auth"],
  database: ["d1", "table"],
  screenshot: ["capture"],
  thumbnail: ["preview", "capture"],
  throttle: ["rate", "limit"],
  throttling: ["rate", "limit"],
  fee: ["bps", "royalty"],
  percentage: ["bps"],
  schedule: ["cron"],
  scheduled: ["cron"],
  secret: ["env"],
  expire: ["ttl", "expires"],
  unique: ["constraint", "primary"],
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

/** Content words of a question, without repeats, plus related source-code words. */
export function questionWords(question: string): { asked: string[]; related: string[] } {
  const raw =
    question
      .normalize("NFKC")
      .toLowerCase()
      .match(/[\p{L}\p{N}_$'/.-]+/gu) ?? [];
  const plain = raw.map((w) => w.replace(/[.'?]+$/g, "")).filter((w) => !STOP.has(w));
  // "Why does X fail" is about X. The complaint is dropped unless nothing else is left.
  const about = plain.filter((w) => !PROBLEM.test(w));
  const kept = about.length > 0 ? about : plain;
  const original = question
    .split(/\s+/)
    .filter((w) =>
      kept.includes(w.toLowerCase().replace(/^[^\p{L}\p{N}_$/]+|[^\p{L}\p{N}_/]+$/gu, "")),
    );
  const asked = [...new Set(words([...original, ...kept].join(" ")))].filter(
    (w) => w.length > 1 || /\d/.test(w),
  );
  const related = kept
    .flatMap((w) => ALSO[w] ?? ALSO[stem(w)] ?? [])
    .concat(FORMS.flatMap(([form, extra]) => (form.test(question) ? extra : [])))
    .flatMap(words)
    .filter((w) => !asked.includes(w));
  return { asked, related: [...new Set(related)] };
}
