# Synthetic platform lab

Issue [#203](https://github.com/GeneratedArt/model/issues/203). The Worker-shaped
`request` handler accepts an in-process Fetch request and a synthetic principal.
Each lab has fresh SQLite, an in-memory object store and a virtual queue clock.
Use `clientRequest("study", "PUT")` as artist A, enqueue and deliver a render,
and fetch its master. The same read as artist B returns HTTP 404. Revocation
removes rows and objects, and a snapshot replay still observes current consent.

The two product revision identities in `SOURCE_CONTEXT` are context for
`/fixture/pieces`, a lab-only route. SQLite uses positional bindings and
transactions in a single process. This does not model D1 replication,
consistency, or provider limits. The queue is synchronous and manually advanced.
Snapshots preserve core piece/master data and omit optional preview data,
pending deliveries, and consent. The retained revocation ledger belongs to the
current lab. Remote parity is unknown. No socket or product account is involved.

Run `pnpm test labs/platform-twin apps/feature-builder`. Each case ends by
closing SQLite and discarding the lab. Drop the opt-in preview column with
`rollbackPreview` to exercise old-client compatibility after reversal.

`replayPlatformCase` runs five fixed cases by ID and records the first
violated invariant, event digest and observation digest. Tests perturb
observations outside the Worker fixture to show that independent checks
flag cross-owner responses, release substitution, duplicate effects and
row/object disagreement. The engineering fixture can vary the Worker, client, SQLite schema
and queue configuration independently. A new preview client requires the approved SQLite column
before it can persist a preview. Old client requests remain usable during this mismatch.
The suite also checks 32 × 32 renderer framing using the existing composition engine and an
independent pixel-bounds measurement.

The foundation references are pinned in the
[platform replay code](https://github.com/GeneratedArt/platform/blob/fc8063130a9e8dbf38b1486036fbd0244a997c80/workers/api/src/account/replay.ts),
[consent contract](https://github.com/GeneratedArt/platform/blob/fc8063130a9e8dbf38b1486036fbd0244a997c80/docs/contracts/consumer-identity-consent.md)
and [master contract](https://github.com/GeneratedArt/platform/blob/fc8063130a9e8dbf38b1486036fbd0244a997c80/docs/contracts/print-masters.md).
