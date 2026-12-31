# IPFS provenance and recovery

Owned by [#29](https://github.com/GeneratedArt/model/issues/29). The issue proposed `adapters/ipfs`, which is outside the workspace groups, so it lives here. It recomputes CIDs, resolves releases and restores them offline. It has no network client: every block source is a function the caller passes in.

```ts
import { approve, reportRelease, restore } from "@generatedart/ipfs-provenance";
```

## What is kept apart

| Value            | Changes when                                                                          |
| ---------------- | ------------------------------------------------------------------------------------- |
| `archiveSha256`  | The ZIP bytes change, including order or compression.                                 |
| `manifestDigest` | A path or a file's bytes change.                                                      |
| `cid`            | The files change **or** the CID version, leaf type, chunk size or link limit changes. |

An approval records all three with the import parameters. There are no default parameters, because a CID without them cannot be recomputed.

`reportRelease` answers five questions separately and gives no overall verdict. Its `subject` names the CIDs and tokens it covers, and it says nothing about others:

- **Integrity**: do the published CIDs equal the approved ones, and were the bytes retrieved and hashed?
- **Layout**: do `<bundle>/index.html`, its static dependencies and `<metadata>/<tokenId>.json` resolve? Does the metadata name this bundle, this token's hash and the contract's renderer?
- **Availability**: how many distinct _operators_ returned every block? An acknowledgement, a repeat of one provider or a second endpoint of one operator adds nothing.
- **Rights**: carried through from the #7 review when supplied.
- **Safety** and **replay**: always `not_assessed`. Issues #23 and #30 own them.

`restore` rebuilds a release from the approved archive with no provider. It proceeds only when revocation is explicitly `clear`.

## Expected paths

The renderer reads `<bundle>/index.html` and the contract reads `<metadata>/<tokenId>.json`. One ZIP used for both CIDs, the case that [#29](https://github.com/GeneratedArt/model/issues/29) describes, is reported as `archive_not_directory`, `metadata_reuses_bundle` and `metadata_unresolved`, even if a provider serves it perfectly.

## Known answers

[`fixtures/cid-known-answers.json`](fixtures/cid-known-answers.json) holds 30 CIDs from `ipfs-unixfs-importer` 15.3.1, generated outside the repository. The importer here shares no code with it.

```bash
node --test packages/ipfs-provenance/test/*.test.ts
```

## Limits and rollback

- A ZIP is refused when two readers could see different files in it. That includes names outside ASCII without the UTF-8 flag, which some versions of Info-ZIP write.
- SHA-256, `raw` and `dag-pb` only. Sharded directories, symlinks and UnixFS metadata are refused, not approximated.
- Dependencies come from a static scan of HTML, scripts and CSS. Where it meets markup, an import or a style that it recognises but cannot read, such as `srcset`, `<base>`, an import map or an import of a variable, it reports `scan_incomplete` and the layout is `unknown`.
- **A clean scan does not prove that nothing is missing.** Any path that a script uses at run time is unseen: `loadImage("a.png")`, `new Image().src`, `fetch`, a worker started from a variable. Contrived markup may also escape it. Loading the artwork in a real browser and watching its requests is the stronger check.
- Comments and strings are told apart exactly only up to the first slash that may be a division or a regular expression, or the first template that holds code. After that, a missing file is reported as `scan_incomplete`, because its name may stand in text.
- Read completely when this was written: p5 1.11.2 as a classic script, three.module.js 0.170.0, Tone 15.0.4, d3 7.9.0, regl 2.1.1, and PixiJS 8.6.0 as a classic script or `pixi.min.mjs`. p5 2.4.0, p5 loaded as a module and `pixi.mjs` give `unknown`.
- Metadata is bound to a token through the `cid` and `hash` in `animation_url`, following the comment in `GenArtProject.sol`. ArtworkManifest v1 (#21) should replace that when it lands.
- All content is synthetic. No gateway, provider or token was contacted.

Removing this directory and its `OWNERSHIP.md` row undoes the change.

An approved metadata root that is absent from the publication is `metadata_cid_missing`, even before token paths are requested. Metadata that has yet to be approved remains optional for a pre-mint record. The current website source still posts a ZIP to its pin provider and initially reuses the bundle CID as the metadata CID. The independent directory reader cannot verify that as a published artwork and metadata pair. [Pinned website script](https://github.com/GeneratedArt/website/blob/fe66ead270bf9e67264460c08ba24a794ff25960/templates/art-template/.github/scripts/pin.mjs)
