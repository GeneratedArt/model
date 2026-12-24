# 0001 — Toolchain

Status: accepted for bootstrap, 2026-12-24. Issue #2.

## Decision

- Node 22, pinned in `.nvmrc`. pnpm 10.28.0, pinned in `packageManager`. Exact dependency versions and a frozen lockfile in CI.
- Node runs TypeScript directly by stripping types. `tsc` only checks. There is no build output to go stale.
- `node:test` for tests and `node:sqlite` with FTS5 for local indexes. Both ship with Node, so there is no native module to compile and nothing extra to download.
- Dependencies may not run install scripts.
- JSON Schema is the source of truth for shared records. Types are generated from it and CI fails when they drift.
- TypeScript 6.0. The current typescript-eslint release does not support 7.

## Consequences

- `node:sqlite` is marked experimental in Node 22. Packages that need their own tables open them through `openPrivateDatabase` in `packages/evidence-store`, so location and settings are decided in one place.
- Node 22 leaves maintenance in April 2027. Moving to the next LTS needs a full `pnpm check` on it first. Only Node 22 has been tested.
- Enums, parameter properties and namespaces are unavailable. The compiler rejects them.
