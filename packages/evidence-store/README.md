# Evidence store

Local persistence for [evidence contracts](../contracts/README.md). Owned by [#2](https://github.com/GeneratedArt/model/issues/2).

- `openDataDir` — the private data directory. Refuses to live inside a Git work tree.
- `openPrivateDatabase` — SQLite for tables a package owns, under the same location rule and with owner-only permissions.
- `DigestStore` — content-addressed bytes. Atomic writes, and every read is checked against its digest.
- `RecordLog` — append-only canonical JSONL, the durable form of records. An interrupted append is reported and `recover` removes only the torn last line.
- `RecordIndex` — a disposable SQLite and FTS5 view of a log. `rebuild` swaps in a complete index or leaves the old one.

`searchClaims` returns only approved, unexpired, current claims from one project at or below a classification. It does not check rights, or whether a claim's sources were revoked. Admission and revocation belong to `packages/memory` (#13), which must write a new claim version to remove one from search.

A log has one writer at a time. The store does not lock, so the caller must.
