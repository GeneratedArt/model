# Connector architecture

Status: accepted for offline work. A live connection needs its own review ([#105](https://github.com/GeneratedArt/model/issues/105)).

## Decision

A TypeScript package in this workspace calls a closed list of Cloudflare operations through its own small transport. It runs in the same process as the host. A local stdio MCP server ([#95](https://github.com/GeneratedArt/model/issues/95)) is a thin front for the same functions.

## Options

| Option                          | For                                          | Against                                                                                                                            | Result                     |
| ------------------------------- | -------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| Own transport over REST         | One retry layer, exact limits, no dependency | We maintain descriptors                                                                                                            | Chosen                     |
| Official TypeScript SDK         | Typed, maintained, no runtime dependencies   | Retries timeouts, 409, 429 and 5xx twice by default, for changes too. Covers the whole API and offers raw requests. 77 MB unpacked | Reference for types        |
| Official Python SDK             | Same coverage                                | A second runtime and lockfile. Contracts, policy and tests here are TypeScript                                                     | Rejected                   |
| `cloudflare-rs`                 | Small binary                                 | Its README calls it a work in progress. A second toolchain                                                                         | Rejected                   |
| Cloudflare's remote MCP         | Nothing to build                             | Broad access through code execution. The credential, the receipts and the project boundary would be outside our control            | Rejected                   |
| Local stdio MCP                 | Works with any host, no open port            | Is a protocol, not a transport                                                                                                     | Front end                  |
| Wrangler and the Cloudflare CLI | Authoritative for builds                     | Reads ambient credentials and runs repository code                                                                                 | Builds only, in the runner |

The SDK can turn its retries off. The deciding points are the closed operation list and one place for deadlines, budgets and receipts.

Checked on 2026-12-24 against `cloudflare` 7.5.0 on npm (`a676afa514671711518f0d45421f65f9091d26a2`), the README files of `cloudflare/cloudflare-typescript`, `cloudflare/cloudflare-rs` and `cloudflare/mcp-server-cloudflare`, and the API schema `cloudflare/api-schemas` at `194ec6f335455631b89ae8d33a1ceb991831076b`. No request was made to the Cloudflare API.

## Order of a call

1. The host makes the `Context`. A tool cannot.
2. Arguments pass a strict schema, and aliases resolve inside the caller's grant.
3. The operation must be in the manifest and enabled.
4. Policy decides. A refusal sends nothing and asks for no credential.
5. The broker lends a credential for this one use.
6. The transport sends within the deadline and the budgets.
7. The adapter reduces the answer to aliases and allowed fields, and policy is asked again before output.
8. The audit log records it. For a change it also records the intent first, and without that record nothing is sent.

## Changes

A change is a plan with a digest, one approval bound to that digest, and an executor that reads back after any uncertain answer. The provider offers no general idempotency key, so a change is never sent again without reading first. In this phase the executor accepts only synthetic ports.

## Consequences

- Provider drift turns an operation off until somebody reviews it ([#73](https://github.com/GeneratedArt/model/issues/73)).
- Two projects share code and never records, aliases, cursors, caches or credentials.
- An operation whose permissions Cloudflare's schema does not name stays disabled until they are known.
