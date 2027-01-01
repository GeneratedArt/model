# ArtworkManifest v1

Owned by [#21](https://github.com/GeneratedArt/model/issues/21). One canonical record of a generative artwork: what must stay fixed, what the artist wants to vary, and what has been checked. [`schemas/artwork-manifest.v1.schema.json`](schemas/artwork-manifest.v1.schema.json) is authoritative and the types are generated from it.

```ts
import { judgeReplay, parseManifest, recipeDigest } from "@generatedart/artwork-manifest";
```

## Reproducibility classes

| Class            | The artist promises                          | A replay fails when                                                                                        |
| ---------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `frozen`         | These exact pixels in one pinned environment | A checkpoint's decoded pixels differ in that environment. Elsewhere a difference is `inconclusive`         |
| `bounded-visual` | Close to a reference                         | More than `maxChangedPixelRatio` of the drawn pixels differ by more than `maxChannelDelta` in some channel |
| `interactive`    | The same state after the same events         | A declared state digest differs. Pixels are never compared                                                 |
| `variable`       | It differs, within named invariants          | An invariant breaks, or it varies less than the artist expected                                            |

The first three need a fixed clock, seeded randomness and recorded inputs. `variable` needs none of these. Nothing in this package pushes a variable work towards determinism.

Drawn pixels are those that differ from the most common color of the reference. Over a gradient or a photograph that is nearly all of them, so there a small missing mark can still stay within the tolerance. Check such marks by place, as `bench/three` does.

A verdict is `pass`, `fail` or `inconclusive`. Something not measured is `inconclusive`, never a pass. A verdict is technical and says nothing about artistic quality.

## Identities

| Digest           | Covers                                                                        | Does not change when                                     |
| ---------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------- |
| `recipeDigest`   | Bundle, dependencies, external inputs, seed, parameters, runtime, frame       | An output is re-encoded, a CID, right or review is added |
| `intentDigest`   | Artist, project, recipe and reproducibility promise. The artist approves this | As above, or a token brings its own hash                 |
| `sampleDigest`   | Full recipe and promise of one example, with its hash and its pixels          | The example changes in any way                           |
| `tokenIdentity`  | Chain, contract, token ID, full token hash                                    | Anything about the recipe or outputs changes             |
| `manifestDigest` | The whole record. Parent links use it                                         | Nothing: any edit changes it                             |
| `rasterDigest`   | Dimensions and decoded RGBA rows                                              | The same pixels are encoded differently                  |

Each is SHA-256 over `generatedart:<domain>\n` and RFC 8785 JSON, using `@generatedart/contracts`. Lists of named items are sorted first, so listing order does not matter.

### One approval, many tokens

An artist approves before the token hashes exist. For a work seeded by its token, `intentDigest` therefore covers the mapping, the streams and the promise, and leaves out the hash, the seed and the digests of the pixels or states it gave. The frame and event numbers stay in. A `released` record declares token seeding with `sample`, and its `minted` records use `token-hash`. Both have the same intent, so the approval carries over. With a `fixed` seed everything is covered.

The approval also holds `sampleDigest`, which names the example the artist saw: its hash, its seed and its pixel or state digests. A `released` record must show that same example. In a `minted` record it still names the example that was approved, and not the token's own picture. **Nobody has approved that picture.** The approval covers the way it was made.

The approval names the artist and the project. It does not cover the title, the repository, or the chain and contract used for minting. Anyone who mints must agree those with the artist separately.

Version 1 of this digest would have asked for a new approval for every token. Version 2 did not name the project.

## Conventions

- Every property is required. Unknown is an explicit `null`. Unknown properties and versions fail.
- Numbers are IEEE 754 doubles. Token IDs are decimal strings. Negative zero is rejected because canonical JSON would hide it.
- Colors name their space and use unpremultiplied alpha. Frame width and height are CSS pixels. Output width and height are raster pixels.
- `adapterClass` keeps software rendering separate from hardware.
- No wallets, email addresses or legal names. The only address field is the contract's. The minter is deliberately absent, so the on-chain token hash cannot be recomputed from this record alone.
- PNG outputs of a `frozen` work must agree with its checkpoints and with each other when frame and environment are the same. Other formats may lose detail, so they are not compared.
- The archive digest, file tree digest and CID are three different things. None can stand in for another.
- `privateProofs` holds salted commitments, never documents or their locations.

## States

A `draft` may be incomplete. A `released` record needs a commit, tree, tag, bundle CID with its import settings, the artist's approval of this exact intent, and an eligible display decision from [`@generatedart/rights`](../../governance/rights/README.md). That decision must be about this project, made by the day the record is created and still in force then, so the work's node in the rights graph carries the project ID. Each use lists what it owes: attribution, AI disclosure and conditions. Obligations and policy version are copied in and not checked here: `decide` is the authority for both. The record cannot tell whether the rights still hold today, so ask `decide` again before showing or selling the work. A `minted` record needs a full mint reference, and its rights may lapse later without unmaking the mint. These checks are for consistency. They do not query a chain or IPFS.

Corrections are new manifests that link to the old digest with `supersedes`. A correction keeps the project, artist, class of evidence, token and mint, and is not older than the record it corrects.

## Seed mappings

Mapping names are permanent. `ga-first8-mulberry32/1` is the product's current rule, recorded with its quirks (website `363e142f`, `workers/renderer/src/index.ts:25`). Only eight hex digits reach the generator, so tokens can share a random stream while staying distinct tokens. A new rule needs a new name.

## Tests

```bash
pnpm test packages/artwork-manifest
```

Seven valid fixtures, 83 rejected mutations and a Python recomputation of every digest. After a schema change run `node packages/artwork-manifest/scripts/gen-types.mjs`, then `node packages/artwork-manifest/test/make-fixtures.ts`.

## Limits

- Session 2 reviewed the digests and `judgeReplay` at `a29be5c`, but not the schema or fixtures in full. Its findings are fixed and the fixes are not yet reviewed. The digests' second implementation has the same author.
- Session 1 reviewed this package at `fdf3eef`. Its findings are fixed and the fixes are not yet reviewed.
- A tolerance just under the maximum is allowed, although it promises almost nothing. That is for the artist to judge.
- The fixtures use placeholder digests. Manifests of rendered synthetic works are in `bench/p5/fixtures/manifests` and `bench/three/fixtures/manifests`.
- Drive documents named in #21 could not be read from this session.
- A minted record alone cannot prove which sample was approved. `lineageProblems` compares it with the record it supersedes, so keep that link and check it.
- An approval records a claim that the artist agreed. Whoever accepts it must check the evidence.

To roll back, revert the commit that added this package.

## CPU fixture evidence

`judgeReferenceReplay` checks a draft synthetic manifest against the exact named CPU reference digest. A browser environment is never attached to this result. Existing browser replay continues through `judgeReplay`, and the historic v1 fixtures retain their canonical bytes. The v1 image output shape refuses audio-only outputs, which need a separate replay companion.

`verifyBundle` compares a supplied in-memory file tree with the validated manifest. It requires the complete file set and checks every byte length and digest. A manifest with placeholder file hashes passes shape validation but fails byte verification. The compiler uses this check when binding a synthetic Python recipe to the original Canvas bundle. `serializeManifest(manifest, 0)` refuses an unsupported downgrade. No v1 bytes or digest domains changed.
