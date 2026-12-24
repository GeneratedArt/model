# Evidence contracts v1

Owned by [#2](https://github.com/GeneratedArt/model/issues/2). Every session exchanges these five records. [`schemas/records.v1.schema.json`](schemas/records.v1.schema.json) is authoritative and the TypeScript types are generated from it.

| Record      | Answers                                                              | ID prefix |
| ----------- | -------------------------------------------------------------------- | --------- |
| `SourceRef` | Where is this evidence, at which revision, and what are its bytes?   | `src_`    |
| `Claim`     | What do we assert, on what evidence, and how far has it been vetted? | `clm_`    |
| `Task`      | What work is allowed, where, with which tools and limits?            | `tsk_`    |
| `Receipt`   | What was attempted, by whom, and what was observed?                  | `rcp_`    |
| `Decision`  | Who independently judged which exact digest, and why?                | `dec_`    |

```ts
import { parseJsonl, resolveEvidence, sealRecord, validateRecord } from "@generatedart/contracts";
```

## Rules

- **Closed.** Unknown properties, record types and versions fail. Every property is required. An unknown value is an explicit `null`.
- **Canonical.** Records are stored as RFC 8785 JSON, one per line, each line ending in a newline. A record has at most 1 MiB, when it is written as well as when it is read. Input that is not byte-identical to its canonical form is rejected. That covers duplicate keys, byte-order marks and lossy numbers.
- **Digested.** `digest` is SHA-256 over `generatedart:record/<schema>/v<version>`, a newline, and the canonical record without `digest`. The prefix stops one kind of digest being passed off as another. Raw content digests have no prefix.
- **Identity and content are separate.** `id` names a thing across versions. `digest` names one exact version. Links carry both, so a changed target is `stale_reference`.
- **Pinned.** Git evidence needs a full commit SHA, blob SHA and path. A line range digests the bytes of those lines, terminators included (`sliceLines`).
- **Project-bound.** Evidence never resolves across projects. `website` and `platform` are different projects.

## Meaning that JSON Schema cannot express

`validateRecord` also enforces:

- Paths have no traversal, empty segments, backslashes or control characters. Timestamps are real instants in UTC with milliseconds.
- A Drive source is never `public`. A synthetic document source is never `observed`.
- A document revision names fixed content, not `latest` or `head`. When offsets are set, `content` describes exactly those bytes.
- Only a `gap` claim may lack evidence. A `conflict` needs two sources.
- A writer task needs a file scope and always needs review. A task cannot depend on itself. Graph-wide cycles are the orchestrator's job.
- A receipt cannot `pass` when a required check did anything but pass. Any other outcome needs a reason code.
- `patchDigest` and the target of a decision on a patch are the digest that `@generatedart/orchestrator` computes on submission, over the base revision and the binary diff. Pass it along. Do not compute another one.
- An approval needs evidence and a `verifier` or `owner` who is not the author.

`resolveEvidence` checks a claim against its sources: present, intact, unchanged, same project, no more restricted than the claim, and no synthetic source under an `observed` claim.

These checks catch mistakes and inconsistent records. They do not authenticate anyone. A principal ID is asserted, not proven, so the component that accepts a record must establish who sent it.

## Commands

```bash
pnpm contracts:validate path/to/evidence.jsonl
```

With no path it validates [`fixtures/valid/golden.jsonl`](fixtures/valid/golden.jsonl). All files in one call form a single evidence set, and claims resolve within it. The newest version of a source by `createdAt` is the current one. [`fixtures/invalid/cases.json`](fixtures/invalid/cases.json) lists rejected records with the expected error code and location.

Failures are `ContractError` with a `code` and a JSON pointer `path`. Messages never contain record values.

## Changing the contract

Any change to a schema, a semantic rule or canonical bytes goes through #2. A change that alters an existing digest is breaking and needs version 2, a `Migration` from version 1, and golden examples for both. `migrateRecord` applies registered steps one at a time and refuses a missing step or a newer version.
