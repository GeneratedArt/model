# Website product map

Owned by [#5](https://github.com/GeneratedArt/model/issues/5). What `GeneratedArt/website` declares, implements and has been made to do at one immutable commit, with a locator for every statement.

Subject: `GeneratedArt/website` at `363e142fb9f636478761e80d94e6dfe752e98159`. No newer commit was on `main` when this was built on 2026-12-24.

## Files

| File                                                                               | Content                                                                         |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| [`fixtures/website-363e142.map.json`](fixtures/website-363e142.map.json)           | Extracted facts, computed gaps and one entry per service                        |
| [`fixtures/website-363e142.records.jsonl`](fixtures/website-363e142.records.jsonl) | `SourceRef` and `Claim` records in the shared contract. Load with `parseJsonl`  |
| [`fixtures/website-vs-platform.json`](fixtures/website-vs-platform.json)           | Names and resources both repositories claim. A separate namespace, never merged |
| [`fixtures/evidence/*.json`](fixtures/evidence)                                    | Receipts from running the pinned source offline                                 |

Session 2 can take symbols and locators from the map. Session 3 can take the `renderer` and `capture` claims and the `renderer` receipt.

## How to read a basis

- **documented** — prose says so. **configured** — a config file declares it. **implemented** — code does it.
- **exercised** — the pinned code was run here, offline. Claims marked `synthetic` used made-up inputs and say nothing about production.
- **conflicting** — two sources disagree, and both are cited.
- **observed** — seen in production. **There are none.** Every service has `production: "unknown"`.

A Wrangler ID, a route or a registry file is configuration. It never becomes a deployment claim. An empty registry stays `unverified:empty`, and one with an address is only `address_recorded_without_chain_evidence`.

## Findings that change what other issues should assume

1. **The contracts do not compile as committed.** `GenArtFactory` fails with "stack too deep" under the committed `foundry.toml`. With `--via-ir` forced, all 9 existing tests pass.
2. **No release can come out of the artist template.** `release.yml` is not a valid workflow, and the unmodified template fails its own static validator for three separate reasons.
3. **A pinned release would not render.** The pin script uploads a ZIP file. The renderer needs a directory. Even with a directory, relative scripts resolve to the renderer origin and return 404.
4. **Replaying a block range inflates `minted_count`**, and a reorganisation leaves orphaned owners in D1.
5. **Review is not bound to a release.** One curator approval in D1 names no revision. On a signed release event the bot calls publish without checking the validation result, tag target or repository owner. The API then answers 409 unless the project is `approved` or `live` (`workers/api/src/routes/projects.ts`), so an unapproved project is not published. An approved one can publish content that nobody reviewed.
6. **The required check probably never reports.** Branch protection asks for `validate-bundle`, the workflow name. The job is called `validate`. This rests on documented GitHub behaviour and was not run.
7. **Production environments declare almost no bindings.** Wrangler does not inherit D1, KV, R2, queues or vars into a named environment.
8. **The website's default configuration names the platform repository's production resources.** The API Worker name, D1 database and two KV namespaces match `platform`'s `production` environment. A plain `wrangler deploy` or remote migration run from the website checkout would target them. What is live was not checked. The website half is the claim `default-config-names-live-looking-resources`. The comparison is in `website-vs-platform.json`, not in a claim, because evidence never crosses projects.

## Commands

```bash
node research/product-map/src/cli.ts verify --repo <website checkout> --platform <platform checkout>
```

```bash
node research/product-map/src/cli.ts diff --repo <website checkout> --to <full SHA>
```

`verify` rebuilds the files from Git objects and compares bytes. Without `--platform` it says that the comparison was not checked. `diff` exits 1 when a binding, cron, event signature, output path or other declaration changed. `build` regenerates the files after a claim or receipt changes.

The build fails when a quoted line is missing or ambiguous, so a claim cannot outlive its evidence. It also refuses a receipt that names another revision, hashed other source files, ran with a network or is empty.

### Reproducing the receipts

[`exercise/run.mjs`](exercise/run.mjs) runs the real scripts, contracts and Workers against in-memory bindings. It refuses a Git checkout, so the product is never modified, an export whose Git tree is not the pinned one, and a session with a network interface up. Run it without a network:

```bash
git -C <website checkout> archive 363e142fb9f636478761e80d94e6dfe752e98159 | tar x -C <empty dir>
```

```bash
env -i PATH="$PATH" unshare -rn node --no-warnings research/product-map/exercise/run.mjs --product <empty dir> --deps <deps dir> --tools <tools dir> --out research/product-map/fixtures/evidence
```

`<deps dir>` holds `node_modules` with esbuild 0.24.0, hono 4.6.0, viem 2.21.0, zod 3.23.8, ulid 2.3.0, siwe 3.0.0 and ethers 6. `<tools dir>` holds `forge` 1.0.0, `solc-0.8.24`, `actionlint` 1.7.7 and a `forge-std` v1.9.6 checkout. The receipts record the tool digests. These tools are not workspace dependencies, and `pnpm check` does not need them.

## Limits

- Receipts come from a session container with its network removed, not from the approved runner in [#17](https://github.com/GeneratedArt/model/issues/17).
- A Wrangler key without a fact kind of its own is kept as a `setting`. TOML the parser does not know is an error.
- Storage keys and queue messages are found only where they are written as literals at the call. A key built elsewhere is not seen.
- Extraction uses patterns for this repository's style, not a compiler. [#9](https://github.com/GeneratedArt/model/issues/9) owns the full symbol graph.
- No GitHub settings, Actions runs, Cloudflare account or chain were read.
- Claims are `pending` until someone other than the author reviews them.
