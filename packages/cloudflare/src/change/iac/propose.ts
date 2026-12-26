import { canonicalize, sha256, structuredDigest, type Sha256 } from "@generatedart/contracts";
import type { Context } from "../../core/contracts/index.ts";
import { shown } from "../workers/index.ts";
import { parseSource, type Value } from "./parse.ts";
import {
  ConfigReviewer,
  invalid,
  PROVIDER_ID,
  REVIEW_OPERATIONS,
  secretsIn,
  type ConfigSource,
  type Problem,
  type ReviewBasis,
} from "./review.ts";

/** A change of the file for a person to review and commit. Nothing here writes one. */
export interface SourceProposal {
  readonly schema: "SourceProposal";
  readonly version: 2;
  readonly path: string;
  readonly commit: string;
  readonly beforeDigest: Sha256;
  readonly afterDigest: Sha256;
  /** Changed lines with their numbers. Provider IDs and what looks like a secret are masked. */
  readonly diff: readonly string[];
  readonly warnings: readonly Problem[];
  /** Digest of the review that the new text passed. */
  readonly reviewDigest: Sha256;
  /** Builds the new text without sending anything. For a person; nothing here runs it. */
  readonly test: string;
  readonly rollback: string;
  readonly basis: ReviewBasis;
  readonly evidenceClass: "synthetic";
  readonly digest: Sha256;
}

const MAX_LINES = 2000;
const MAX_PARTS = 100;
const MAX_WIDTH = 1000;

/** The lines that differ, by the longest common subsequence. */
export function lineDiff(before: string, after: string): string[] {
  const [a, b] = [before.split("\n"), after.split("\n")];
  if (a.length > MAX_LINES || b.length > MAX_LINES) throw invalid("a file has too many lines");
  const width = b.length + 1;
  const common = new Uint16Array((a.length + 1) * width);
  const at = (i: number, j: number) => common[i * width + j] ?? 0;
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      common[i * width + j] =
        a[i] === b[j] ? at(i + 1, j + 1) + 1 : Math.max(at(i + 1, j), at(i, j + 1));
    }
  }
  const diff: string[] = [];
  let [i, j] = [0, 0];
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i += 1;
      j += 1;
    } else if (j >= b.length || (i < a.length && at(i + 1, j) >= at(i, j + 1))) {
      diff.push(`-${i + 1}: ${a[i] ?? ""}`);
      i += 1;
    } else {
      diff.push(`+${j + 1}: ${b[j] ?? ""}`);
      j += 1;
    }
  }
  return diff;
}

/** Also finds what a comment holds, which no parser sees. */
const SECRET_LINE =
  /(SECRET|TOKEN|PASSWORD|PASSWD|PASSPHRASE|PRIVATE|CREDENTIAL|KEY)\w*["']?\s*[=:]|:\/\/[^/\s@]*:[^/\s@]+@|-----BEGIN|(?<![A-Za-z0-9])(sk|rk|whsec|gh[a-z]|github_pat|xox[a-z]|AKIA|eyJ)[\w-]{12}/i;
/** Long, with letters and digits, and not a path or a digest that a reader would know. */
const OPAQUE = /(?=[\w+=-]*\d)(?=[\w+=-]*[A-Za-z])[\w+=-]{24,}/g;

/**
 * The path and the section have only characters that mean nothing to a shell, and stand behind
 * an equals sign, so neither can be an option of its own.
 */
const testCommand = ({ path, section }: ConfigSource): string =>
  // An empty name is the top level, whatever CLOUDFLARE_ENV says.
  `pnpm exec wrangler deploy --dry-run --config=${path} --env=${section ?? '""'}`;

export class SourceProposer extends ConfigReviewer {
  /** Shows a new text of a registered configuration as a diff, if it is valid. */
  propose(
    context: Context,
    { configRef, text }: { readonly configRef: string; readonly text: string },
  ): Promise<SourceProposal> {
    return this.run(context, REVIEW_OPERATIONS.propose, async () => {
      const source = await this.source(configRef);
      return {
        target: source.worker,
        work: (basis) => {
          const before = this.text(source.digest);
          if (before === text) throw invalid("the text is the same");
          const review = this.review(context, source, text, basis);
          const [problem] = review.problems;
          if (problem !== undefined) throw invalid(`${problem.at}: ${problem.what}`);
          const isClean = this.#isClean(source, before);
          const show = (line: string) => {
            const mark = /^[-+]\d+: /.exec(line)?.[0] ?? "";
            const rest = line.slice(mark.length);
            if (rest.length > MAX_WIDTH) return `${mark}(hidden, it is too long to check)`;
            const isHidden = (!isClean && mark.startsWith("-")) || SECRET_LINE.test(rest);
            return `${mark}${isHidden ? "(hidden, it may hold a secret)" : this.#mask(context, source, rest)}`;
          };
          const proposal: Omit<SourceProposal, "digest"> = {
            ...{ schema: "SourceProposal", version: 2, path: source.path, commit: source.commit },
            ...{ beforeDigest: source.digest, afterDigest: sha256(text) },
            diff: lineDiff(before, text).map(show),
            warnings: [...review.warnings, ...this.#elsewhere(source, before, text)],
            reviewDigest: review.digest,
            test: testCommand(source),
            rollback: "revert the commit; a deployment made from it is undone by its own plan",
            basis,
            evidenceClass: "synthetic",
          };
          return { ...proposal, digest: structuredDigest("iac-source-proposal/v2", proposal) };
        },
      };
    });
  }

  /** Parts of the file that change too. Only the chosen environment was checked against the grant. */
  #elsewhere({ path, section }: ConfigSource, before: string, text: string): Problem[] {
    const parts = (one: string): Map<string | null, string> => {
      const { env = {}, ...top } = parseSource(path, one) as Record<string, Value>;
      const list = Object.entries(env as Record<string, Value>);
      return new Map([
        [null, canonicalize(top)],
        ...list.map(([name, part]) => [name, canonicalize(part)] as const),
      ]);
    };
    const now = parts(text);
    let former: ReturnType<typeof parts>;
    try {
      former = parts(before);
    } catch {
      // It cannot be read, so everything counts as new.
      former = new Map();
    }
    const changed = [...new Set([...now.keys(), ...former.keys()])].filter(
      (name) => name !== section && now.get(name) !== former.get(name),
    );
    // The new text has few parts, or it would not be valid. The former one may have had many.
    const more = { at: "/env", what: `${changed.length - MAX_PARTS} more parts change` };
    return changed
      .slice(0, MAX_PARTS)
      .map((name) => ({
        at: name === null ? "/" : `/env/${shown(name)}`,
        what: "this part changes too; what it leads to was not checked against the grant",
      }))
      .concat(changed.length > MAX_PARTS ? [more] : []);
  }

  /** Whether the former text can be shown. A secret may span lines, so one hides them all. */
  #isClean(source: ConfigSource, text: string): boolean {
    try {
      return secretsIn(parseSource(source.path, text)).length === 0;
    } catch {
      return false;
    }
  }

  /** Puts the alias in place of a provider ID, so that two of them can be told apart. */
  #mask(context: Context, { worker }: ConfigSource, line: string): string {
    const { directory, zones } = this.ports;
    const nameOf = (id: string): string => {
      for (const kind of ["kv_namespace", "d1_database"] as const) {
        const found = directory.aliasOf(context, kind, worker.scopeAlias, id);
        if (found?.environment === context.environment) return `(ID of ${kind} ${found.alias})`;
      }
      const zone = zones.find(
        ({ ref }) => directory.resolve(context, ref)?.pathIds["zone_id"] === id,
      );
      return zone === undefined ? "(ID, not granted)" : `(ID of zone ${zone.ref.alias})`;
    };
    return line
      .split(PROVIDER_ID)
      .map((part) => part.replace(OPAQUE, "(masked)"))
      .flatMap((part, i) => [
        ...(i === 0 ? [] : [nameOf([...line.matchAll(PROVIDER_ID)][i - 1]?.[0] ?? "")]),
        part,
      ])
      .join("");
  }
}
