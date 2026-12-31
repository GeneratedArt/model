# Reproducible repair evidence

Issue [#49](https://github.com/GeneratedArt/model/issues/49). Supply ordered
observations with the frozen base, head, dependency lock, environment and
oracle. Failed and blocked attempts are retained with their own digest and
optional source locations. No raw log text is accepted. A failing baseline
and passing candidate must match the independent review packet. A green
retry at an unchanged head with a failing observation yields
`inconsistent-retry`. A skipped mandatory environment blocks handoff and a
missing rollback check yields `rollback-unverified`.

Run `pnpm test apps/repair`. Export packet digests from the local review
workflow. Drop the consumer to roll back this interface. The packet produces
no release, GitHub or deployment actions.
