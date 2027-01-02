# Feature patch fixture

Issue [#213](https://github.com/GeneratedArt/model/issues/213). Pass a pinned
model revision and either `preview-field` or `queue-recovery` to
`proposeFixturePatch`. Pass the result and the current base to
`evaluateFixturePatch`. The latter reads a bounded set of one-line fixture
files, computes a unified diff, and runs an independently defined Fetch/SQLite
suite with the same checks against the base, candidate and reversed tree.

An optional preview is visible to the owning new client and the old client
continues to receive its original two fields without a preview. Recovery retries
a temporarily failed queue delivery after two virtual ticks. An altered
evaluator path, wrong base, malformed fixture or empty diff is refused. A patch
changing one tier while leaving its contract incompatible blocks the review
packet. The synthetic candidate revision identifies fixture bytes.

Run `pnpm test apps/feature-builder`. Use the original fixture file map to
revert. The package has no GitHub write capability. Browser and model proposals,
live worktrees and hidden evaluation against arbitrary code require the
existing lease, isolation, provenance and human review gates. The fixture
exercises an in-process Fetch client, so it provides no browser qualification.

## Supervised fixture workflow

```bash
scratch=$(mktemp -d)
node apps/feature-builder/src/demo.ts --fixture-only "$scratch" "$(git rev-parse origin/main)"
```

Use an existing private scratch parent outside every Git working tree. In a Cloud workspace
whose root is itself a checkout, use an approved host temporary directory outside it. The
command prepares three synthetic tasks for the optional preview field, delayed queue recovery,
and creative renderer framing. Planning pins the Model source, citations, budget and file
scopes. The existing orchestrator leases the planner, baseline runner and implementer in
dependency order. The writer only receives bounded, declarative fixture data.

An independent fixture oracle is bound to the checks and relevant evaluator source bytes.
The host computes the Git diff, reapplies it in a separate worktree, verifies the scope and
reconstructs the exact base tree with the reverse diff. The local review draft links the
synthetic base, head, regression artifacts, repair history and dry-run release information.
The preview study deliberately tries an incompatible Worker-only patch before the bounded fix.
It preserves the failed control observations.

Changing the plan budget, approved paths, context or current base invalidates the plan decision.
The CLI records a synthetic operator decision scoped to the local fixture run. A separate human
review remains required for promotion. Synthetic results cannot qualify a model or the L2 cohort.
Scratch worktrees are removed on exit. Keep the emitted proposal and reverse patch to reproduce
the experiment.
