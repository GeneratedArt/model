# Rights and eligibility v1

Owned by [#7](https://github.com/GeneratedArt/model/issues/7). Decides which purposes a source, asset or artwork may be used for, and what
happens when permission is withdrawn. This is policy triage, not legal advice. Anything
unclear goes to a person.

```bash
pnpm test governance/rights
```

```bash
node governance/rights/src/cli.ts decide governance/rights/fixtures/synthetic-gallery.graph.json out-mixed commercial 2026-03-01T00:00:00.000Z
```

## Interface for other sessions

```ts
import { decide, isCurrent, sweepIndex } from "@generatedart/rights";

const d = decide(graph, {
  subject: "out-lattice",
  purpose: "index",
  at: "2026-03-01T00:00:00.000Z",
});
if (d.outcome === "eligible") use(d.obligations);

// Later, before using it again. `at` is now.
isCurrent(d, graph, { subject: "out-lattice", purpose: "index", at });
```

- `decide` never throws. An unreadable graph, unknown subject, unknown purpose or impossible
  time gives `pending_review`.
- Only `eligible` permits use. Treat `denied` and `pending_review` as "do not use".
- `at` is always supplied by the caller. The policy never reads a clock.
- A stored decision expires. Call `isCurrent` before relying on one: it fails when the graph
  digest or policy version changes, the decision itself was altered, `validUntil` passes, or the use differs in subject, purpose,
  territory, venue or number of copies.
- Call `sweepIndex` after every event. It returns entries to keep, entries to suspend and
  content-free markers for entries to delete.

The contracts are `schemas/rights-graph.v1.schema.json` and
`schemas/eligibility-decision.v2.schema.json`. Unknown properties and versions are rejected.

## Model

Nodes are platform software, artist source, outputs, dependencies, assets, textures, fonts,
model weights, datasets and derivatives. An edge `from → to` means `from` needs rights in
`to`. Grants attach a basis, evidence, purposes, limits, notices and retention to one node.
Events are append-only.

| Purpose                 | Covers                                |
| ----------------------- | ------------------------------------- |
| `index`                 | Storing in a retrieval index          |
| `evaluate`              | Use as an engineering or test fixture |
| `display`               | Showing on screen                     |
| `exhibit`               | Showing in a venue                    |
| `commercial`            | Sale or resale                        |
| `physical-reproduction` | Prints and objects                    |
| `redistribute`          | Giving out copies                     |
| `training`              | Fitting any model                     |

No purpose implies another.

## Decision rules

Each node in the subject's dependency closure is judged alone. The worst result wins:
`denied`, then `pending_review`, then `eligible`. Every edge type counts, so an unknown
dataset holds everything made with the model trained on it.

Two rules look past a single node:

- **Consent to train travels.** Data a model was trained on must permit `training` as well as
  the purpose asked about. Otherwise a missing consent would disappear one step downstream.
  Whatever weights are built from counts as training data, however the edge is labelled and
  also when it came through a tool. That includes other weights, so tuning a model needs a grant
  that permits training with it. A `trained-on` edge must start at weights.
- **Inputs must be declared.** An output, derivative or set of weights holds with
  `INPUTS_NOT_DECLARED` when nothing it depends on is a source, asset, texture or dataset. Software
  or a font alone, whatever is inside the software, or things made from each other, does not say what it is made of.

For one node:

1. A withdrawal, takedown or quarantine on the node denies. A dispute holds.
2. A grant is **live** when it has started, has not reached `expiresAt` and is not withdrawn.
3. A grant is **proven** when it has evidence verified by the decision time, by somebody other
   than the person who recorded it, with no dispute, and its basis is not `platform-default`,
   `public-url` or `unknown`.
4. `license` and `public-domain` bases do not prove training consent.
5. Limits on territory, venue and total copies deny when exceeded and hold when the caller
   does not say.
6. A usable permission beside any live prohibition is a conflict and holds.
7. A proven prohibition denies. An unproven one holds.
8. A held permission holds. A lapsed one denies.
9. If no grant mentions the purpose, a node with a proven live grant denies, because silence
   is not permission. Otherwise it holds. The difference is what is unknown: under verified
   terms that do not mention prints, nothing about the terms is in doubt, and a new grant is
   needed, not a review.

The repository's MIT declaration and the product's CC-BY-NC-4.0 project default stay separate.
A license that a platform sets by default is recorded as `platform-default`. It cannot grant
anything until the artist confirms it.

## Withdrawal and retention

`applyEvent` returns a new graph and a receipt listing each node and purpose whose answer
changed. `notRecallable` lists affected works with pinned, minted or printed copies. Software
cannot recall those, so a person decides what to do. A withdrawal cannot be reversed; record
a new grant. Other events are resolved with evidence by somebody who neither raised the event nor
recorded a grant it concerns. If the resolver records such a grant later, the event is open
again as a dispute until somebody else resolves it. That holds for a takedown too: it permits
nothing and deletes nothing. The same person under a second name cannot be noticed.

`retention` answers a separate question: whether stored bytes may still be kept.
`retain` and `hold` never permit use. An ended grant that states no retention rule gives `review`,
unless another grant still states a later date.

## How it is tested

- 37 hand-written cases in `fixtures/decisions.json`.
- `reference/policy.py`, a second implementation of the rules above, compared on 3,000
  random graphs and all eight purposes.
- An outcome review by session 2 on 2026-12-24, at `4dc9602`, without reading the evaluator. It
  agreed with 24 of the 28 cases then present. Its objections led to policy 1.1.0: the two
  rules above and three new cases.
- A code review by session 6 on 2026-12-24, at `a29be5c`. Its findings led to policies 1.2.0, 1.3.0 and 1.4.0 and to
  decision format 2, which records the place and number of copies. It accepted 1.4.0 with limits.
- A review by session 1 on 2026-12-24, at `fdf3eef`, led to policy 1.5.0. Session 6
  accepted that with limits at `cd648bb`. Its findings led to policy 1.6.0, and session 1's at `6ad96e4` to policy 1.7.0, not yet reviewed.
- Nine seeded defects in the evaluator, each caught by at least one test (run by hand on
  2026-12-24, not automated).

## Not settled

- **Independent approval.** Two other sessions reviewed the outcomes and the code. No person
  has approved the cases. The approval status stays `pending`.
- **A graph belongs to no project.** Only `graphId` names it. Whoever loads one must know that it
  is the right one.
- **The graph is taken at its word.** Weights recorded as an asset, or a dataset recorded as a
  tool, escape the training rules. Whoever records a node must check its kind.
- **Three choices for the policy owner.** Grants are alternatives, so one limited to Germany and
  another limited to five copies together allow any number of copies in Germany. Withdrawing one
  of two grants leaves the other in force. A required attribution may be blank.
- **Obligations are listed, not enforced.** `decide` returns the attribution and AI disclosure
  owed. Whoever uses the work must show them.
- The conservative choice to hold a derivative on every training dataset needs a decision
  from whoever owns policy.
- Drive documents named in issue #7 were not readable from this session, so nothing here
  claims to reflect them.
- Evidence digests are recorded, not fetched. The verifier must check the bytes.

To roll back, revert the commit that added this package. `packages/artwork-manifest` imports it.

## Extended uses in policy 1.8

The graph also evaluates `cite`, `image-study`, `transform`, `audio-use`, `store`, `publish`
and `commercial-publication`. Each needs its own verified grant. `RIGHTS_PURPOSES` includes all
policy purposes. `PURPOSES` preserves the published ArtworkManifest v1 projection. Use
`prepareRights` to validate and snapshot a graph once for a bounded batch. It applies the same
request validation and decision policy as `decide`.

An expired grant holds no additional uses. A withdrawal sweeps every affected purpose in the
extended set, including transformations and cached publications.
