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

## The pinned release script

At website revision `363e142fb9f636478761e80d94e6dfe752e98159`, `pin.mjs` uploads one ZIP and records its CID as both the bundle and the metadata. The renderer reads `<cid>/index.html` and the contract reads `<cid>/<tokenId>.json`. The test "the pinned release script's output" reproduces this: it reports `archive_not_directory`, `metadata_reuses_bundle` and `metadata_unresolved`, even though the provider serves the ZIP perfectly. The run of the real script and renderer is recorded in [`research/product-map`](../../research/product-map/README.md).

A correct directory is still not enough for that renderer. It serves injected HTML from its own path without a base URL, so relative assets return 404 there. This package checks the bundle, not that renderer.

## Known answers

[`fixtures/cid-known-answers.json`](fixtures/cid-known-answers.json) holds 30 CIDs from `ipfs-unixfs-importer` 15.3.1, generated outside the repository. The importer here shares no code with it.

```bash
node --test packages/ipfs-provenance/test/*.test.ts
```

## Limits and rollback

- A ZIP is refused when two readers could see different files in it. That includes names outside ASCII without the UTF-8 flag, which some versions of Info-ZIP write.
- SHA-256, `raw` and `dag-pb` only. Sharded directories, symlinks and UnixFS metadata are refused, not approximated.
- Dependencies come from a static scan of HTML, scripts and CSS. Paths that a script builds or passes to `fetch` are not seen, and nor are the contents of an SVG image. Where the scan meets something else it cannot read, such as `srcset`, `<base>`, a script called `art.txt` or an import of a variable, it reports `scan_incomplete` and the layout is `unknown`.
- A clean scan does not prove that nothing is missing. For example, `new Image().src`, `new Audio()`, `new Worker(new URL("x", location.href))` and import maps are not followed. A capture in a real browser is the stronger check.
- Common libraries can be `unknown`, because words such as `import` in their strings or comments are not told apart from code. The review found this for p5, `three.module.js` and Tone. `three.module.min.js`, d3 and regl were clean.
- Metadata is bound to a token through the `cid` and `hash` in `animation_url`, following the comment in `GenArtProject.sol`. ArtworkManifest v1 (#21) should replace that when it lands.
- All content is synthetic. No gateway, provider or token was contacted.

Removing this directory and its `OWNERSHIP.md` row undoes the change.
