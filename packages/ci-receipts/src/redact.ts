import { Reject } from "./reject.ts";

/**
 * Removes credential-shaped and personal text. This is a backstop and not a
 * detector of every secret: an unknown format passes. The stronger control is
 * that raw logs are never stored, only parsed fields.
 *
 * Input is hostile, so no rule may scan the same text again from every start.
 * Repeats in front of a fixed word are bounded or begin at a fixed place.
 */
const RULES: readonly [string, RegExp][] = [
  ["pem", /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g],
  ["github-token", /(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})/g],
  [
    "jwt",
    /(?<![A-Za-z0-9_-])(?=([A-Za-z0-9_-]*?eyJ))\1[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g,
  ],
  ["cloud-key", /(?:AKIA|ASIA)[A-Z0-9]{16,}/g],
  ["provider-key", /\b(?:sk|rk|pk)[-_](?:live|test|proj|ant)?[-_]?[A-Za-z0-9_-]{16,}/g],
  ["provider-key", /(?<![A-Za-z0-9])(?:sk|rk|pk)[-_](?:live|test|proj|ant)[-_][A-Za-z0-9_-]{16,}/g],
  ["registry-token", /npm_[A-Za-z0-9]{20,}/g],
  ["chat-token", /xox[abeoprs]-[A-Za-z0-9-]{10,}/g],
  ["authorization", /authorization["']?\s*[:=][^\n]*/gi],
  // A recovery phrase is many plain words, so the rest of the line goes.
  ["mnemonic", /(?:mnemonic|(?:seed|recovery)[ _-]?phrase)["']?\s*[:=][^\n]*/gi],
  ["url-credential", /([a-z][a-z0-9+.-]{0,30}:\/\/)[^\s/@:]+:[^\s/@]+@/gi],
  ["authorization", /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi],
  [
    "assignment",
    /(?:secret|token|passw(?:or)?d|api[_-]?key|private[_-]?key|jwt|mnemonic)[A-Za-z0-9_-]{0,100}["']?\s*[:=]\s*(?:"[^"]*|'[^']*|[^\s"',;}]{4,})/gi,
  ],
  ["email", /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,255}\.[A-Za-z]{2,}/g],
  ["session", /(?<![A-Za-z0-9])s_[0-9A-HJKMNP-TV-Z]{26}_[0-9a-f]{32}/g],
];

/** Characters that do not print. They could split a secret and hide it from a rule. */
const invisible = (text: string): string =>
  text.replace(
    // eslint-disable-next-line no-control-regex -- control characters are what this removes
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]|\p{Default_Ignorable_Code_Point}|\p{Cf}/gu,
    "",
  );

declare const clean: unique symbol;
/** Only `Redactor` can make one. The store accepts nothing else. */
export type Redacted = string & { readonly [clean]: true };

export class Redactor {
  readonly #markers: readonly string[];
  #count = 0;
  constructor(markers: readonly string[] = []) {
    this.#markers = markers.map(invisible);
    if (this.#markers.some((m) => m.length < 6))
      throw new Error("markers must have at least 6 characters");
  }

  text(raw: string, max = 500): Redacted {
    let out = invisible(raw);
    for (const marker of this.#markers) {
      this.#count += out.split(marker).length - 1;
      out = out.replaceAll(marker, "[redacted:marker]");
    }
    for (const [name, rule] of RULES) {
      out = out.replace(rule, (_all, scheme: unknown) => {
        this.#count++;
        return name === "url-credential" ? `${String(scheme)}[redacted]@` : `[redacted:${name}]`;
      });
    }
    // Cut only after redaction, so a secret cannot survive as a prefix.
    out = out.slice(0, max);
    if (this.#markers.some((m) => out.includes(m))) throw new Reject("REDACTION_FAILED");
    return out as Redacted;
  }

  get count(): number {
    return this.#count;
  }
}
