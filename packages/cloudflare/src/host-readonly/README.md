# Local read-only Cloudflare host

[#178](https://github.com/GeneratedArt/model/issues/178) adds an opt-in host using the existing #105 REST guard, broker, authorizer, manifest and transport. No installed application registers it. No provider port, secret lookup, network startup, or approval is supplied by default. `preflightReadHost()` reports `disabled` without contacting the broker or the provider.

The first supported operations are `d1.databases.get`, `d1.databases.list`, and `r2.buckets.get`. Each requires an exact sampled target in the certification plan. The host checks returned D1 and R2 identities, filters D1 lists by scoped grants, and gives trusted inventory adapters only documented metadata fields. The adapter is private to the host. Model callers should use the existing typed inventory tools and their alias-based outputs.

1. Run `preflightReadHost(config)` with the trusted commit, manifest digest, expected credential generation and #105 read scope. It describes the reviewed plan for a single development or preview account. Statuses distinguish disabled, unsupported, malformed, and manifest or permission mismatch.
2. The operator supplies a separate decision and token attestation for the exact plan digest through the trusted `attest` port. Expiry, account, grant, generation and permission set are verified around dispatch and release. Keep credentials inside the existing broker.
3. `openReadHost(config, context, ports)` exposes only `OperationClient.read`. The default mode accepts a synthetic port. An approved port requires a distinct explicit mode and the same independent preflight and approval. `readonlyHttps` accepts an injected fetch. It requests manual redirects, accepts HTTPS only for the Cloudflare API origin and bounds response streams through the existing transport. The transport caps each call at six requests, two attempts per page, and 512 KiB per response. The certification guard caps the session.

Builds, telemetry, GraphQL, S3, writes, named POST reads, generic URLs, production, and every operation without a reviewed response identity remain unavailable here. Nothing in this change authorizes or qualifies a real account. #105 owns separate operator trials. Close the local host to roll back and retain its audit history.

```bash
node scripts/test.mjs packages/cloudflare/test/host-readonly
```
