# Symbol, contract and workflow index at immutable revisions

Owned by [#9](https://github.com/GeneratedArt/model/issues/9).

Reads a local Git object database at one full commit SHA and answers where something is defined, what it reaches and which tests touch it. Every node and edge carries a path and line range. It never fetches, checks out or runs anything from the target repository.

```bash
git clone --bare https://github.com/GeneratedArt/website /path/outside/this/checkout/website.git
```

```bash
node packages/repo-graph/src/cli.ts findings --repo /path/outside/this/checkout/website.git --namespace website --ref 363e142fb9f636478761e80d94e6dfe752e98159
```

`index`, `trace --from <text>` and `impact --base <ref>` take the same options. Add `--db <file>` to keep the index. Keep that file outside any Git work tree.

## How it works

1. **Snapshot.** A ref resolves to a commit SHA first. Blobs come from `git cat-file`.
2. **Admission.** Credential-like files, pasted logs, vendored libraries, lockfiles and binaries are excluded. Each exclusion is stored with its reason.
3. **Facts.** Extraction is a pure function of one path and its bytes, cached by extractor version and blob SHA. A new commit re-reads only changed blobs.
4. **Links.** The whole graph is relinked from facts, so an incremental index equals a clean one. The tests compare their digests.
5. **Findings.** `analyse` compares facts from different files, such as a queue payload with the type its consumer needs. Nothing about the product is hard-coded except the path of the artist template.

| Source                  | Read as                                                                  |
| ----------------------- | ------------------------------------------------------------------------ |
| TypeScript, JavaScript  | Imports, symbols, Hono routes, mounts, guards, queue sends, SQL, signals |
| Astro, Jekyll           | Frontmatter script, layouts, includes, scripts, iframes, inline scripts  |
| Wrangler                | Workers, bindings, queue producers and consumers, crons, environments    |
| SQL migrations, Drizzle | Tables, columns, references and any difference between the two           |
| Solidity, Foundry       | Contracts, functions, events, emits, tests                               |
| GitHub workflows        | Triggers, jobs, steps, secret names, unknown top-level keys              |

Namespaces never mix. `GeneratedArt/platform` can be indexed beside the website, but no edge crosses between them.

## Revisions

The audited baseline is `363e142fb9f636478761e80d94e6dfe752e98159`. On 2026-12-24 it was also the head of `main`, so there was no newer commit to separate. Every record names its own SHA, so a later commit is a different index and never overwrites the audited one.

## Limitations

- Names resolve by import and declaration, not by type. A call through a variable is not followed. If two Solidity contracts define the same function name, the call stays unresolved.
- An edge from a URL to a route matches on path only, because hosts come from configuration.
- "Every job fails" is said only when no branch or early exit lies between the queue handler and the check. That reads syntax, so an exception thrown earlier or a call through a variable is not seen.
- Message types are looked up in the consumer and the files it imports directly.
- Findings marked `inference` depend on browser, GitHub or Cloudflare behaviour. Their `unresolved` list says what was not checked.
- Nothing here shows what is deployed.
