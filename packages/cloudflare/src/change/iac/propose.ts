import { sha256, structuredDigest, type Sha256 } from "@generatedart/contracts";
import type { Context } from "../../core/contracts/index.ts";
import { ConfigReviewer, invalid, PROVIDER_ID, REVIEW_OPERATIONS } from "./review.ts";

/** A change of the file for a person to review and commit. Nothing here writes one. */
export interface SourceProposal {
  readonly schema: "SourceProposal";
  readonly version: 1;
  readonly path: string;
  readonly commit: string;
  readonly beforeDigest: Sha256;
  readonly afterDigest: Sha256;
  /** Changed lines with their numbers. Provider IDs are masked. */
  readonly diff: readonly string[];
  /** Digest of the review that the new text passed. */
  readonly reviewDigest: Sha256;
  readonly test: string;
  readonly rollback: string;
  readonly evidenceClass: "synthetic";
  readonly digest: Sha256;
}

const MAX_LINES = 2000;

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
        work: () => {
          const before = this.text(source.digest);
          if (before === text) throw invalid("the text is the same");
          const review = this.review(context, source, text);
          const [problem] = review.problems;
          if (problem !== undefined) throw invalid(`${problem.at}: ${problem.what}`);
          const proposal: Omit<SourceProposal, "digest"> = {
            ...{ schema: "SourceProposal", version: 1, path: source.path, commit: source.commit },
            ...{ beforeDigest: source.digest, afterDigest: sha256(text) },
            diff: lineDiff(before, text).map((line) => line.replace(PROVIDER_ID, "(ID)")),
            reviewDigest: review.digest,
            test: "run the checks of the project and validate the file at its new commit",
            rollback: "revert the commit; a deployment made from it is undone by its own plan",
            evidenceClass: "synthetic",
          };
          return { ...proposal, digest: structuredDigest("iac-source-proposal/v1", proposal) };
        },
      };
    });
  }
}
