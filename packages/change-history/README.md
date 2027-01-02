# Repository change history

Issue [#47](https://github.com/GeneratedArt/model/issues/47). This package imports read-only
observations of a repository ID, PR base and head, merge parents, workflow attempts and review
disposition. Admit a complete page sequence atomically. Replaying a delivery leaves the
manifest unchanged. A closure needs separate review evidence to be recorded as rejected
or abandoned.

A deleted file and unique added path with the same blob form a rename candidate. Two possible
destinations leave the rename unresolved. A revert is a separate observed change.
`symbolTimeline` reads the existing graphs at the exact base and result commits. The
workflow check reports missing references only with complete path coverage. Existing ask
consumers may read a cited timeline under the same authorization as other repository facts.

Three closed website PRs were replayed as source metadata. The replay excludes reviewer
messages and CI logs. Workflow attempts with an unknown outcome stay unknown.

```sh
pnpm test packages/change-history apps/ask
node packages/change-history/test/measure.ts
```

Rollback reopens an earlier observation set, retaining revoked access and latest source
decisions. A partial page can be retried from its last trusted cursor.

The issue and pull request query surface matches approved observations by exact reference or
by changed path terms. It deduplicates updates to each pull request, preserves a distinct
merge disposition, and exposes immutable observation digests. The ask integration uses the
same graph store for both sides of the change. A selected archive cannot prove that a
missing path was deleted. Issue references are links to recorded associations.

Pass a canonical UTC `asOf` instant to `timeline` or `historySearch` to select observations
available at that time before taking the latest disposition of each PR. Ask supplies the
authorized query time. A later merge receipt cannot revise an earlier answer.
