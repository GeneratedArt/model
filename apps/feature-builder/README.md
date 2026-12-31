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
