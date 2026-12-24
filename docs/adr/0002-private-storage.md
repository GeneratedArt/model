# 0002 — Private storage outside the checkout

Status: accepted for bootstrap, 2026-12-24. Issue #2.

## Decision

Private evidence, indexes, telemetry and receipts live under one data directory, never in a Git checkout:

1. `GENERATEDART_HOME` when it is set. It must be an absolute path.
2. Otherwise `$XDG_DATA_HOME/generatedart`, or `~/.local/share/generatedart`.

Code that opens the directory refuses a location inside any Git work tree and creates it with owner-only permissions.

SQLite databases are derived. Every index can be deleted and rebuilt from stored records. The records and the content-addressed objects are what must be backed up.

## Consequences

- `.gitignore` and `pnpm repo:check` are backstops, not the control.
- Records may name private sources by opaque ID, so exported records inherit their classification.
