import { Reject } from "./reject.ts";

/**
 * Removes credential-shaped and personal text. This is a backstop and not a
 * detector of every secret: an unknown format passes. The stronger control is
 * that raw logs are never stored, only parsed fields.
 */
const RULES: readonly [string, RegExp][] = [
  ["pem", /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g],
  ["github-token", /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})/g],
  ["jwt", /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g],
  ["cloud-key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ["provider-key", /\b(?:sk|rk|pk)[-_](?:live|test|proj|ant)?[-_]?[A-Za-z0-9_-]{16,}/g],
  ["url-credential", /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+:[^\s/@]+@/gi],
  ["authorization", /\b(?:bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi],
  [
    "assignment",
    /\b[A-Za-z0-9_-]*(?:secret|token|passw(?:or)?d|api[_-]?key|private[_-]?key|jwt|mnemonic)[A-Za-z0-9_-]*["']?\s*[:=]\s*["']?[^\s"',;}]{4,}/gi,
  ],
  ["email", /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g],
  ["session", /\bs_[0-9A-HJKMNP-TV-Z]{26}_[0-9a-f]{32}\b/g],
];

declare const clean: unique symbol;
/** Only `Redactor` can make one. The store accepts nothing else. */
export type Redacted = string & { readonly [clean]: true };

export class Redactor {
  readonly #markers: readonly string[];
  #count = 0;
  constructor(markers: readonly string[] = []) {
    if (markers.some((m) => m.length < 6))
      throw new Error("markers must have at least 6 characters");
    this.#markers = markers;
  }

  text(raw: string, max = 500): Redacted {
    let out = raw;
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
    /* eslint-disable no-control-regex -- control characters are what this removes */
    out = out
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, " ")
      .slice(0, max);
    /* eslint-enable no-control-regex */
    if (this.#markers.some((m) => out.includes(m))) throw new Reject("REDACTION_FAILED");
    return out as Redacted;
  }

  get count(): number {
    return this.#count;
  }
}
