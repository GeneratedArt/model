# Release evidence

Owned by [#28](https://github.com/GeneratedArt/model/issues/28). The issue proposed `adapters/github-release`, which is outside the workspace groups, so it lives here. It explains whether a release tag is linked to the source that was reviewed. It reads stored evidence only and has no GitHub client, credentials or webhook endpoint.

```ts
import { DOCUMENTED_POLICY, parseEvidence, traceRelease } from "@generatedart/github-release";
```

`parseEvidence` accepts a closed set of facts. `traceRelease` drops untrusted deliveries, then answers eleven steps separately:

`onboarding` · `repository` · `codeowners` · `protection` · `review` · `validation` · `source` · `tag` · `release` · `pin` · `publish`

Each step is `satisfied`, `failed` (evidence shows it is wrong) or `missing` (nobody showed it), with reasons and evidence IDs. Any failure makes the verdict `blocked`, and any gap makes it `incomplete`. Only a full set is `verified`.

## Binding

The tag's commit must be the merge commit of a pull request. The merge commit's tree must equal the tree of the reviewed head. Reviews and the `validate-bundle` run must be on that same head. The release's CIDs must be valid, unchanged, and the ones retrieved and published. A release without a metadata CID can still be verified, because metadata may follow the mint. `metadataCid` is then `null`.

## Order

`at` is when the event happened, such as `submitted_at`, `completed_at` or `merged_at`. For state without an event time (a tag, code owners, branch protection) it is when that state was read.

- An approval or a passing check counts only if it was in force at the merge. One that came later is `review_after_merge` or `check_after_merge`.
- Code owners and protection need a reading from before the merge. A later reading alone is `missing`.
- A tag or release dated before the merge fails, and so does a publish dated before its release.
- An objection, a dismissal or a failed rerun still counts after the merge.
- Trees have no order, because a commit SHA fixes its content. The last retrieval of a CID decides whether it is available.
- The last label on the application decides, and the artist must also have been approved at the merge.
- Every required check has to have succeeded on the merged head, in every workflow that has a job of that name.

Every job of the `validate-bundle` workflow has to pass, and one of them has to be the validating job. Branch protection has to require that job by name.

## Deliveries

- The same delivery ID with the same content is one event. With different content, every copy is refused.
- A redelivery under a new ID with the same content and time is also one event.
- An invalid or unchecked signature, or another repository's ID or name, is refused. What it would have shown then counts as missing.
- Input order never changes the result.

## Two review policies

| Policy                   | Needs                              |
| ------------------------ | ---------------------------------- |
| `implemented-1-approval` | One curator approval               |
| `documented-2-of-5`      | Two approvals from a panel of five |

[#28](https://github.com/GeneratedArt/model/issues/28) names both. The caller chooses which one decides, and `reviewByPolicy` always shows both. Choosing between them is the product owner's decision.

## Commands, limits and rollback

```bash
node --test packages/github-release/test/*.test.ts
```

[`fixtures/complete-release.json`](fixtures/complete-release.json) is the passing example, and the tests derive the counterexamples from it. All of it is synthetic.

- Signature and pin verdicts are inputs. This package does not recompute them.
- It cannot tell whether a pull request weakened the validation workflow itself.
- An administrator can bypass branch protection. The trace checks what happened, not what was allowed.

Removing this directory and its `OWNERSHIP.md` row undoes the change.

The source and template workflow review was refreshed at website revision `fe66ead270bf9e67264460c08ba24a794ff25960`. Onboarding, the template or bare fallback, branch protection, review, pin acknowledgement and internal publication remain distinct. The repository receipt reports both curator policies. It cannot certify the template's pin response because the current script submits the ZIP and assigns its CID to metadata. [Artist routes](https://github.com/GeneratedArt/website/blob/fe66ead270bf9e67264460c08ba24a794ff25960/workers/api/src/routes/artists.ts) · [GitHub App](https://github.com/GeneratedArt/website/blob/fe66ead270bf9e67264460c08ba24a794ff25960/workers/api/src/lib/github-app.ts) · [Pin script](https://github.com/GeneratedArt/website/blob/fe66ead270bf9e67264460c08ba24a794ff25960/templates/art-template/.github/scripts/pin.mjs)
