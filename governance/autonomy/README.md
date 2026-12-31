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
