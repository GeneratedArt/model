# Staged autonomy

Issue [#52](https://github.com/GeneratedArt/model/issues/52). Evaluate one
transition at a time with the programme thresholds from #1, a live exact-head
evidence generation, independently assigned reviewer and supervisor, and an
owner decision retrieved by digest. A missing mandatory check, expired
evidence, synthetic observation, changed model or consumed decision blocks
promotion. A denied action freezes the proposed transition.

Pass `SessionStop.signal` to the existing dispatch and runner cancellation
interfaces. Freezing cancels locally before the policy kill-switch write.
Resume through that existing owner-controlled path and create a fresh session.
The in-memory used approval set must be supplied by a trusted, serialized host
before this can control more than one process. Production release, payment,
custody, training and signing are outside this operation set.

Run `pnpm test governance/autonomy`. Fixture tests exercise refusal and
threshold logic. No real stage promotion or cohort qualification was granted.

## Closed-loop rehearsal

`LearningCycle` accepts a host-resolved owner grant for the exact revision, model,
policy, generation and stage. It admits only the existing data-only fixture changes
for explicitly granted features. It retrieves authorized lesson digests for a
verified failed observation, exercises the candidate and rollback against the
existing fixture oracle, and returns a synthetic packet awaiting independent review.
Use authenticated memory for any later admission.

`CycleLedger` stores private checkpoints and atomically consumes a grant and any
recovery checkpoint once. It records attempt quota and pending work before evaluation.
Retain the latest checkpoint digest independently. Reopening its scope requires
a fresh owner grant, a trusted halted checkpoint with no outstanding work and a scope
contained within the previous one. Attempts already recorded continue to count.
Unsettled work after a crash requires an external recovery decision.

The host calls `reconcile` on permission changes or lease expiry and `shutdown` for an
emergency stop. Cancellation happens before persistence. A stale grant, invalid scope,
checkpoint failure or repeated evaluation failure blocks further work. The passing
path emits a review packet for fixture data in memory. Production autonomy still
requires the independent evidence and human decisions defined by the promotion gates.
