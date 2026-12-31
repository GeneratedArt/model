# Contract conformance and payout oracles

Owned by [#31](https://github.com/GeneratedArt/model/issues/31). Checks `GenArtFactory`, `GenArtProject` and `RoyaltySplitter` at website revision `363e142fb9f636478761e80d94e6dfe752e98159` against expected values that are computed here and never read back from a contract. Nothing is deployed, signed or broadcast. This is not an audit or a certification.

## Two kinds of evidence

| Kind             | Where                      | What it can support                                                                                        |
| ---------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Synthetic oracle | `src/`, `test/`            | What the specification implies. Says nothing about the contracts.                                          |
| Executed tests   | `fixtures/evidence/*.json` | What the pinned bytecode did in an offline Foundry run in this session's container. Not the runner of #17. |

## Commands

```bash
node --test bench/contracts/test/*.test.ts
```

The Foundry runs need `forge` 1.0.0, `solc-0.8.24` and `forge-std` v1.9.6 in one directory and a `git archive` of the pinned website. Hashes of the tools, the product's Solidity files and every file in `forge-std/src` are in [`foundry/pins.json`](foundry/pins.json). A missing or changed one of these, or a network interface that is up, exits 2 with `blocked`.

```bash
unshare -rn node bench/contracts/foundry/run.mjs --product <website> --tools <tools>
```

Add `--mutants` to seed 17 defects one at a time and `--write` to update the receipts.

## Results

- Every run forces `via_ir`.
- The suite passes, and it replays 160 model operations. It compares each error selector, then the final owners, balances and hashes.
- It detects 17 of 17 seeded defects. The first version missed one, the `from` check in `transferFrom`, and a test was added for it.

This repository is public. What the runs say about weaknesses in the product or its tests goes to the owner privately and is not committed here.

`checkInterfaces` compares an ABI with the EIP texts. A declared interface ID never changes a verdict, and the best possible verdict is `abi_shape_only`.

## Payout arithmetic

Artist and gallery shares round down. The platform receives everything left.

| Balance (wei) | Gallery | Artist  | Gallery share | Platform |
| ------------- | ------- | ------- | ------------- | -------- |
| 0             | either  | reverts | reverts       | reverts  |
| 1             | either  | 0       | 0             | 1        |
| 9999          | no      | 8499    | 0             | 1500     |
| 9999          | yes     | 8499    | 499           | 1001     |
| 10000         | no      | 8500    | 0             | 1500     |
| 10000         | yes     | 8500    | 500           | 1000     |

Royalties are a signal from `royaltyInfo`. They are kept apart from mint proceeds and are never evidence that anyone paid.

## Limits and rollback

Fuzzing used 1000 runs and invariants 64 × 64 with a fixed seed. Gas, compiler correctness and any deployed bytecode were not checked. The deployment registries are empty, so no address was tested. Removing this directory and its `OWNERSHIP.md` row undoes the change.

The Solidity source and test pins were compared with the current website checkout at `fe66ead270bf9e67264460c08ba24a794ff25960`. The Node suite exercises the independent ABI, royalty signalling, exact wei splits and proceeds conservation. A fresh pinned native run passed all 15 independent tests under an isolated network namespace using Forge 1.0.0, solc 0.8.24 and forge-std v1.9.6. It used the archived `363e142f` source. The retained mutant receipts refer to their original run.
