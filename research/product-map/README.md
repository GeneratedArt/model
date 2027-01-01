# Website product map

Owned by [#5](https://github.com/GeneratedArt/model/issues/5). What `GeneratedArt/website` declares and implements at one immutable commit, with a locator for every statement.

Subject: `GeneratedArt/website` at `363e142fb9f636478761e80d94e6dfe752e98159`. No newer commit was on `main` when this was built on 2026-12-24.

## Files

| File                                                                               | Content                                                                        |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| [`fixtures/website-363e142.map.json`](fixtures/website-363e142.map.json)           | Extracted facts and one entry per service                                      |
| [`fixtures/website-363e142.records.jsonl`](fixtures/website-363e142.records.jsonl) | `SourceRef` and `Claim` records in the shared contract. Load with `parseJsonl` |

**This repository is public.** Findings about weaknesses in the product go to its owner privately. That includes the receipts from running the product offline, the gaps between its configurations and the comparison with `platform`. None of them is committed here.

## How to read a basis

- **documented** — prose says so. **configured** — a config file declares it. **implemented** — code does it.
- **exercised** — the pinned code was run offline. No such claim is published here.
- **conflicting** — two sources disagree, and both are cited.
- **observed** — seen in production. **There are none.** Every service has `production: "unknown"`.

A Wrangler ID, a route or a registry file is configuration. It never becomes a deployment claim. An empty registry stays `unverified:empty`, and one with an address is only `address_recorded_without_chain_evidence`.

## Commands

```bash
node research/product-map/src/cli.ts verify --repo <website checkout>
```

```bash
node research/product-map/src/cli.ts diff --repo <website checkout> --to <full SHA>
```

`verify` rebuilds the files from Git objects and compares bytes. `diff` exits 1 when a binding, cron, event signature, output path or other declaration changed. `build` regenerates the files after a claim changes. `gaps` and `compare` print their findings and write no file. Do not paste their output into this repository.

The build fails when a quoted line is missing or ambiguous, so a claim cannot outlive its evidence. It also refuses a receipt that names another revision, hashed other source files, ran with a network or is empty.

## Limits

- A Wrangler key without a fact kind of its own is kept as a `setting`. TOML the parser does not know is an error.
- Storage keys and queue messages are found only where they are written as literals at the call. A key built elsewhere is not seen.
- Extraction uses patterns for this repository's style, not a compiler. [#9](https://github.com/GeneratedArt/model/issues/9) owns the full symbol graph.
- No GitHub settings, Actions runs, Cloudflare account or chain were read.
- Claims are `pending` until someone other than the author reviews them.

## Two-repository source maps

The read-only capture and inspection commands use the #9 graph and keep a separate
identity and revision for each repository. The archive is a bounded selection. An
unavailable file or undocumented deploy step stays unknown.

```sh
node research/product-map/src/capture-archive.ts --repository GeneratedArt/website --revision <full-sha> > /path/outside/checkout/website.json
node research/product-map/src/inspect-archive.ts --archive /path/outside/checkout/website.json --repository GeneratedArt/website --repository-id 729939093 --revision <full-sha> --namespace website
```

The pinned website revision is `fe66ead270bf9e67264460c08ba24a794ff25960`. Platform is
a different repository, ID `1219002684`, checked at
`dd5ce97aabc52e5c5da1db72b35eb53126b90e4d`. The selection uses source and manifest files.
Its results carry exact blob and line citations for declared routes, bindings, handlers,
workflow jobs, SQL and contract declarations, and build paths. Production is unknown.
The comparison fails closed when passed different repositories. Switching back to an
earlier map requires reopening that exact commit and rebuilding its source receipts.

Architecture view version 2 includes the coverage and selection digest, and a topology mapped
from the repository graph. It identifies configured and implemented source connections and
seals separate endpoint and reference citations. An unresolved target stays empty. Full source
bytes remain outside the repository. The map does not establish a deployed service state.
