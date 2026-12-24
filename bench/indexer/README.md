# Base log replay and cache reconstruction

Owned by [#32](https://github.com/GeneratedArt/model/issues/32). An offline reducer that rebuilds projects, ownership, supply and token hashes from `ProjectCreated`, `Transfer` and `Minted`. It has no RPC client and writes to no database. The ledger is the authority and D1 is a cache rebuilt from it.

```ts
import { createIndex, ingest, reportDrift, tokenReceipt } from "@generatedart/bench-indexer";
```

## Rules

- **Identity.** An event is `chain : block hash : transaction hash : log index`. Base 8453 and Base Sepolia 84532 never share state.
- **Supply.** Supply is the number of tokens, never a counter. A repeated or overlapping read has nothing to add to.
- **Atomic.** `ingest` returns a new state or throws. State and checkpoint are stored as one text with one digest, so neither can be saved without the other.
- **Reorganisation.** A different block at a known height rewinds to the shared parent. If the read starts above that parent, it fails with `ancestor_unknown` and the caller steps back. Nothing stops a rewind while no finality was ever declared.
- **Missing logs.** Tokens are minted in sequence and each transfer names the current owner. A break is `history_inconsistent`. A block that returns different logs the second time is `log_set_changed`.
- **Token hashes.** They come from `Minted` or from a contract read at a canonical block. A failed read leaves the hash unresolved and never replaces a known one.

## Finality policy `base-finality/v1`

`safe` and `finalized` come only from the node's block tags with a matching block hash. Everything else is `provisional`. Confirmation counts are not accepted. A receipt is `final` when the mint, the last ownership change and the token hash are all settled. A wrong chain or a placeholder address throws, and missing evidence leaves `final: false` with the reasons.

## Compared with the current indexer

`CurrentIndexer` models `workers/indexer/src/index.ts` at website `363e142fb9f636478761e80d94e6dfe752e98159`. A test holds it to the recorded run of the real Worker in [`research/product-map`](../../research/product-map/README.md).

| Two mints and one transfer                  | Current indexer              | Replay         |
| ------------------------------------------- | ---------------------------- | -------------- |
| Clean backfill                              | count 2                      | supply 2       |
| Same range again                            | count 4                      | supply 2       |
| Then an overlapping range                   | count 5                      | supply 2       |
| Two-block reorganisation                    | both owners wrong            | both correct   |
| Second 2000-block chunk fails, then a retry | count 4                      | supply 2       |
| Failed `tokenHashes` read                   | stores `0x` over a good hash | keeps the hash |

## Commands, limits and rollback

```bash
node --test bench/indexer/test/*.test.ts
```

One test runs 150 random histories with overlaps, repeats, shuffled logs and reorganisations. It compares each with a clean replay and with the separate contract model in `bench/contracts`.

- All chains are synthetic. No Base data was read, and the committed deployment registries contain no addresses.
- A range needs every block header, which costs more requests than reading logs alone.
- The index trusts the newest read. It cannot tell a reorganisation from a node on the wrong fork, and it does not shorten when a node only reports a lower head.
- Logs omitted from the end of a block are found only if a later event or a second read disagrees.

Removing this directory and its `OWNERSHIP.md` row undoes the change.
