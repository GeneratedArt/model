# Knowledge and dataset lifecycle progress

Baseline main is `d1752f4124abb2bc5ff45c8caf8b64e5a03d3f2a`. PR #292 already shipped
the original offline governance and paired-corpus fixtures. This branch builds on the same
contracts and adds regression tests for current permissions, source revisions and forked
history. No shared configuration, manifests or CI changes are needed.
[Ownership coordination](https://github.com/GeneratedArt/model/issues/2#issuecomment-8241184001)

| Issue | Change and regression evidence                                                                                              | Remaining dependency                                                    |
| ----- | --------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| #3    | A sheet at the wrong revision or under a denied ancestor cannot be counted. A narrower read preserves out-of-range history. | Live inventory and canonical register remain `PENDING_REGISTER_LOOKUP`. |
| #7    | Cached rights expire at a scheduled independent verification, before obligations can change.                                | Real grant and legal review.                                            |
| #8    | Bounded authorized placements feed the semantic projection; an exact revision binds every excerpt.                          | Authorized Drive access and #176 consumer rollout.                      |
| #13   | A changing recovery witness rolls back the memory import and permits a retry.                                               | Operation with a deployed trusted witness remains unverified.           |
| #19   | Restored active claims recheck revoked source and artifact lineage.                                                         | Deployed remote storage, cost and live recovery remain unverified.      |
| #50   | Loss of a lookup or ranker grant during ranking withholds results.                                                          | Approved local ranking model and blinded relevance review.              |
| #184  | An independently verified model approval is necessary even when a model declaration is syntactically complete.              | Signed terms, artist and legal review, live chain state.                |
| #204  | A fork cannot replace already observed history. Cold starts and old index restores reapply current permissions.             | Independently operated checkpoint and external backups.                 |
| #237  | A scoped grant cannot transfer to a different artwork revision named by the graph.                                          | Cultural and participant decisions for real material.                   |
| #200  | Stored previews reapply current permissions before reading and verify exact rendered bytes.                                 | Independently curated private holdout.                                  |
| #214  | The screening run stops before opening another descriptor when its candidate epoch becomes stale.                           | Approved descriptors and independently judged near-copy cases.          |

The expected outcome is a bounded refusal with no private result. The first valid read
and its denied or revoked counterpart run offline with original synthetic fixtures.
Use the earlier disposable index or program version for rollback while preserving the
latest trusted checkpoint and withdrawals. Full test commands and exact-head evidence
are recorded in the pull request.
