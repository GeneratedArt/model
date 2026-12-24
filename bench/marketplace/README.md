# Edition reconciliation

Owned by [#33](https://github.com/GeneratedArt/model/issues/33). Joins the evidence for one edition into a single trace and says which actions it gives a reason to stop. It moves no funds, signs nothing and contacts nothing.

```ts
import { explain, reconcile } from "@generatedart/bench-marketplace";
```

| Evidence                                   | From                                                                 |
| ------------------------------------------ | -------------------------------------------------------------------- |
| Reviewed source release                    | `packages/github-release` (#28)                                      |
| Bundle, metadata and availability          | `packages/ipfs-provenance` (#29)                                     |
| Contract fields                            | One read of the public getters at a known block                      |
| Mint, owner, supply, token hash, finality  | `bench/indexer` (#32)                                                |
| D1 rows                                    | Compared with the ledger, never used to decide                       |
| Approved terms, render receipt, use grants | Local stand-ins, see below                                           |
| Physical request                           | The collector signs elsewhere. Only the signature's verdict arrives. |

## Actions

Each problem blocks only the actions that depend on it. A finding is `missing` when no evidence was supplied and `diverged` when evidence disagrees. `eligible` means that nothing in the evidence is a reason to stop. It is not an authorisation.

| Evidence                                | Display                            | Mint     | Render               | Physical request           |
| --------------------------------------- | ---------------------------------- | -------- | -------------------- | -------------------------- |
| Grant for that use                      | required                           | required | required             | required (`print`)         |
| Stored artwork                          | required                           | required | required             | through the render receipt |
| Metadata checked for this very token    | required                           |          |                      |                            |
| Release trace                           |                                    | required |                      | required                   |
| Contract matches approved terms         | known block, metadata and renderer | required | required             | required                   |
| Price, remaining supply                 |                                    | required |                      |                            |
| Token hash                              | required                           |          | required             | required                   |
| Index agrees with finality evidence     | required                           | required | required             | required                   |
| Final mint and owner                    |                                    |          |                      | required                   |
| Render receipt                          |                                    |          | only if it disagrees | required                   |
| One signed request by the present owner |                                    |          |                      | required                   |

- An artifact report counts only for the bundle, metadata, token and hash named in its `subject`, and only while the ledger confirms that hash and the contract names that metadata and renderer.
- The report is `synthetic` when any of its evidence is. A denied rights review blocks every action.
- Artwork that the dependency scan could not fully read is `artwork_unread`, which blocks display, mint and render. A load check by a named person, for that very bundle, settles it and nothing else. It covers every token, although the files that an artwork loads may depend on its token hash. The reviewer's name is asserted, not proven. The report names who settled it, and a synthetic check makes the whole report synthetic. If any such check found a file missing, the artwork is `artwork_broken`. A contract read before the last indexed block is `contract_stale`.
- A release trace is digested again here. One that was edited is `release_altered`.
- Owning a token never provides a print grant. A royalty is always reported as `signal_only`.
- A transfer after a request blocks the request, even if the token has since come back.
- A repeated notification is one request. Two different requests for one token need a person.
- Wei amounts are decimal strings and `bigint`. Any other format is refused.

[`src/divergence.ts`](src/divergence.ts) holds the explanation and recovery for each problem, and `explain` prints them with evidence digests.

## Commands

```bash
node --test bench/marketplace/test/*.test.ts
```

The state table in [`test/marketplace.test.ts`](test/marketplace.test.ts) was written by hand from the issue, and every divergence has to appear in it.

## Compared with the pinned product

At website `363e142fb9f636478761e80d94e6dfe752e98159`, `request-physical` compares the caller with the D1 owner. It does not read the ledger or check rights, a render or the release. A stale cache therefore accepts the previous owner. The exercised run is in [`research/product-map`](../../research/product-map/README.md).

## Limits and rollback

- `ApprovedTerms`, `RenderReceipt` and `UseGrant` are stand-ins until ArtworkManifest v1 (#21), the render receipt (#30) and the rights decision (#7) reach `main`. Moving to them is follow-up work.
- Everything is synthetic. The digests identify evidence and do not authenticate who supplied it.
- Checkout, suppliers and shipping are out of scope.

Removing this directory and its `OWNERSHIP.md` row undoes the change.
