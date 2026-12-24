# Contract conformance and payout oracles

Owned by [#31](https://github.com/GeneratedArt/model/issues/31). Checks `GenArtFactory`, `GenArtProject` and `RoyaltySplitter` at website revision `363e142fb9f636478761e80d94e6dfe752e98159` against expected values that are computed here and never read back from a contract. Nothing is deployed, signed or broadcast. This is not an audit or a certification.

## Three kinds of evidence

| Kind              | Where                               | What it can support                                                                                        |
| ----------------- | ----------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Synthetic oracle  | `src/`, `test/`                     | What the specification implies. Says nothing about the contracts.                                          |
| Source inspection | `fixtures/website-363e142.abi.json` | The compiled ABI's shape. Compiled with solc 0.8.24 and via-IR.                                            |
| Executed tests    | `fixtures/evidence/*.json`          | What the pinned bytecode did in an offline Foundry run in this session's container. Not the runner of #17. |

## Commands

```bash
node --test bench/contracts/test/*.test.ts
```

The Foundry runs need `forge` 1.0.0, `solc-0.8.24` and `forge-std` v1.9.6 in one directory and a `git archive` of the pinned website. Hashes of the tools, the product's Solidity files and every file in `forge-std/src` are in [`foundry/pins.json`](foundry/pins.json). A missing or changed one of these, or a network interface that is up, exits 2 with `blocked`.

```bash
unshare -rn node bench/contracts/foundry/run.mjs --product <website> --tools <tools>
```

Add `--mutants` to seed 17 defects one at a time, `--against product` to run the product's own tests, and `--write` to update the receipts.

## Results

- The product's committed Foundry settings do not compile: `GenArtFactory` fails with "Stack too deep". Every run here forces `via_ir`. The product's tests cannot run as committed.
- Independent suite: 21 of 21 tests pass. It replays 160 model operations and compares each error selector, then the final owners, balances and hashes.
- The independent suite detects 17 of 17 seeded defects. The first version missed one, the `from` check in `transferFrom`, and a test was added for it.
- The product's own 9 tests pass with `via_ir` and detect 5 of 17.

### What the product's tests detect

Each row removes or alters the quoted code. "Not detected" means every product test still passed.

| Contract          | Code changed                                                     | Product tests that fail                                            |
| ----------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------ |
| `GenArtProject`   | `abi.encode(_bundleCID, _artist, block.number)`                  | **not detected**                                                   |
| `GenArtProject`   | `tokenId, msg.sender, block.prevrandao`                          | **not detected**                                                   |
| `GenArtProject`   | `totalMinted >= editionSize`                                     | `test_supplyCapEnforced()`                                         |
| `GenArtProject`   | `msg.value != pricePerMint`                                      | **not detected**                                                   |
| `GenArtProject`   | `mint() external payable nonReentrant`                           | `test_reentrancyOnMintReverts()`                                   |
| `GenArtProject`   | `if (ownerOf[tokenId] != msg.sender) revert NotOwner();`         | **not detected**                                                   |
| `GenArtProject`   | `if (from != msg.sender) revert NotOwner();`                     | **not detected**                                                   |
| `GenArtProject`   | `if (to == address(0)) revert InvalidRecipient();`               | **not detected**                                                   |
| `GenArtProject`   | `balanceOf[from] -= 1;`                                          | **not detected**                                                   |
| `GenArtProject`   | `if (msg.sender != artist) revert NotArtist();`                  | **not detected**                                                   |
| `GenArtProject`   | `if (bytes(metadataCID).length != 0) revert AlreadyFinalized();` | **not detected**                                                   |
| `GenArtProject`   | `emit Transfer(address(0), msg.sender, tokenId);`                | **not detected**                                                   |
| `RoyaltySplitter` | `ARTIST_BPS   = 8500`                                            | `test_splitterMath_noGallery()`, `test_splitterMath_withGallery()` |
| `RoyaltySplitter` | `bal - toArtist - (galleryAddr == address(0) ? 0 : toGallery)`   | `test_splitterMath_noGallery()`                                    |
| `RoyaltySplitter` | `if (bal == 0) revert NothingToRelease();`                       | **not detected**                                                   |
| `RoyaltySplitter` | `if (msg.sender != governor) revert NotGovernor();`              | **not detected**                                                   |
| `GenArtFactory`   | `) external onlySteward returns`                                 | `test_factoryAccessControl()`                                      |

The reentrancy guard has a regression test in the product. Role checks on metadata and on the gallery setting do not.

## Conformance

`supportsInterface` returns true for ERC-721, but the ABI lacks `approve`, `setApprovalForAll`, `getApproved`, `isApprovedForAll`, both `safeTransferFrom` overloads and two events. The report is `incomplete`. A declared ID never changes a verdict, and the best possible verdict is `abi_shape_only`.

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

## Behaviour to review

Characterised by executed tests, reported for independent contract review, and not changed here.

- `ownerOf` returns the zero address for an unknown token instead of reverting.
- One payee that refuses ETH blocks every release of that splitter.
- The factory accepts a royalty above 100% and accepts duplicate slugs.
- The token hash depends on `block.prevrandao`, so it cannot be derived from a release alone. The indexer has to read it from `Minted` or from the contract.
- `setMetadataCID("")` succeeds and does not finalise anything.

## Limits and rollback

Fuzzing used 1000 runs and invariants 64 × 64 with a fixed seed. Gas, compiler correctness and any deployed bytecode were not checked. The deployment registries are empty, so no address was tested. Removing this directory and its `OWNERSHIP.md` row undoes the change.
