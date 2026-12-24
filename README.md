# GeneratedArt Intelligence

A private-by-default local engineering assistant for generative art. It answers repository questions with traceable evidence first. Supervised patches, creative tools and independent verification follow only after their gates pass.

This repository is public. It holds code, specifications and synthetic fixtures. It never holds private research, credentials, model weights, personal data or uncleared artist material.

Programme plan: [#1](https://github.com/GeneratedArt/model/issues/1).

## Start

Requires Node 22.18 or later in the 22 line, and pnpm 10.28.0. The version tested in CI is in `.nvmrc`.

```bash
pnpm install --frozen-lockfile
```

```bash
pnpm check
```

Only the install needs a network. After it, every command works offline. Node runs the TypeScript sources directly, so there is no build step.

| Command                                  | Purpose                                              |
| ---------------------------------------- | ---------------------------------------------------- |
| `pnpm check`                             | Everything CI runs                                   |
| `pnpm test packages/contracts`           | Tests under one path                                 |
| `pnpm test --coverage`                   | All tests with coverage                              |
| `pnpm contracts:validate [file.jsonl …]` | Validate evidence files, or the golden examples      |
| `pnpm gen:types`                         | Regenerate types after a schema change               |
| `pnpm repo:check`                        | Reject secrets, private links, weights and databases |

## Layout

Each directory has one owning issue. See [OWNERSHIP.md](OWNERSHIP.md). A README that says **reserved** marks a package with no implementation yet.

- [`packages/contracts`](packages/contracts/README.md) — the shared SourceRef, Claim, Task, Receipt and Decision records
- [`docs/adr`](docs/adr) — architecture decisions
- [`AGENTS.md`](AGENTS.md) — working rules for every contributor, human or agent

## Licence

No licence has been chosen for this repository. Until the owner adds one, no permission to reuse is granted.
