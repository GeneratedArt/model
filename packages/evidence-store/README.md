# Evidence store

Local persistence for [evidence contracts](../contracts/README.md). Owned by [#2](https://github.com/GeneratedArt/model/issues/2).

- `openDataDir` — the private data directory. Refuses to live inside a Git work tree, or in an existing directory that other users can open.
- `openPrivateDatabase` — SQLite for tables a package owns, under the same location rule and with owner-only permissions.
- `DigestStore` — content-addressed bytes. Atomic writes, and every read is checked against its digest. `delete` also removes what an interrupted write of the object left. It cannot tell that from a write still running in another process, which then fails.
- `RecordLog` — append-only canonical JSONL, the durable form of records. An append is all or nothing: after an interruption the log refuses to be read until `recover` undoes the whole append. A version that is not newer than the current one of its ID is refused. The log has no clock, so check for dates in the future before you append: only a version dated later still could replace such a record.
- `writeAtomic`, `openPrivateFile`, `requireOutsideWorkTree` — the pieces the others use.
- `RecordIndex` — a disposable SQLite and FTS5 view of a log. `rebuild` swaps in a complete index or leaves the old one.

`searchClaims` returns only approved, unexpired, current claims from one project at or below a classification. It does not check rights, or whether a claim's sources were revoked. Admission and revocation belong to `packages/memory` (#13), which must write a new claim version to remove one from search. A claim that another one names in `supersedes` stays too, because the store does not judge who may replace what. A query has at most 64 words and 1,000 characters, not counting repeats. Each Chinese or Japanese character is a word, and so is each part of a name with underscores.

Every one of these keeps its files to their owner and refuses a Git work tree, as [ADR 0002](../../docs/adr/0002-private-storage.md) requires.

A log has one writer at a time. The store does not lock, so the caller must. A log that lost whole lines at its end still reads as valid, because nothing in the log says how long it should be. Keep a digest elsewhere if that matters, as `labs/evidence-sync` does.
