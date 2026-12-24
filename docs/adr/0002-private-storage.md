# 0002 — Private storage outside the checkout

Status: accepted for bootstrap, 2026-12-24. Issue #2.

## Decision

Private evidence, indexes, telemetry and receipts live under one data directory, never in a Git checkout:

1. `GENERATEDART_HOME` when it is set. It must be an absolute path.
2. Otherwise `$XDG_DATA_HOME/generatedart`, or `~/.local/share/generatedart`.

Code that opens the directory refuses a location inside any Git work tree and creates it with owner-only permissions.

Index databases are derived. They can be deleted and rebuilt from stored records. The records and the content-addressed objects are what must be backed up.

The orchestrator's database is the exception. It is the primary copy of leases, submissions and approvals, because those need transactions. Back it up with its `drafts` directory. Its tasks, receipts and decisions can also be exported as records.

## Consequences

- `.gitignore` and `pnpm repo:check` are backstops, not the control.
- Records may name private sources by opaque ID, so exported records inherit their classification.
