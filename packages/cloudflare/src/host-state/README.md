# Durable plan status

[#186](https://github.com/GeneratedArt/model/issues/186) extends the existing SQLite `PlanJournal`. The read-only `planStatus` adapter accepts an issued caller context and opaque plan reference. It checks the original project, principal and environment and reauthorizes the plan's targets. The view omits approvals, original requests, provider IDs, config values and artifact bytes. It reports the journal revision, expiry, original plan manifest and read-back operation origins. Unresolved attempts report `needsReconciliation`. This port can be integrated by the #95 owner alongside the existing MCP dry-run and plan views.

SQLite uses writer transactions to enforce idempotency, admission capacity, resource locks and fenced compare-and-set. The idempotency key combines project, principal, environment and the server request ID. Repeating an equivalent request before expiry yields its original reference. An intent, manifest, scope or precondition change under the same key is a conflict. The schema upgrades v1 journals in place without rewriting attempt events or activity receipts. Older intent records without an operation version keep their existing manifest and remain legacy for exact descriptor resolution.

Defaults admit at most 64 retained plans per project and principal and 4,096 total plans and tombstones per journal. The journal keeps a hashed request tombstone for seven days after pruning an expired, unstarted and unlocked draft. It never removes an approved or interrupted attempt, a held lock, a plan with outcome evidence, or its audit history. At capacity, new plans are refused. Keep recovery capacity available before a batch. Operators can use the clock-based `prune` method, together with the existing private-store backup process, for safe retention. Keep the database and backups outside Git with the original scope. A rollback to a v1 executable requires a backup of the v1 journal. Preserve the upgraded file and its newer events for recovery.

## Recovery

1. Open a new connection to the same private journal and inspect status using the original caller scope. Review the archived plan manifestation and fresh observation origins separately. A verified effect records what was read and does not prove which actor caused it.
2. Reconcile an interrupted or uncertain attempt using read-only provider evidence and the existing activity chain. Unchanged state, elapsed time or a lost confirmation does not prove the request was never sent. Only an authoritative refusal or the existing audit proof that an unsent operation is fenced can establish that result.
3. Keep the lock and receipt links when evidence is unavailable, including for a failed rollback confirmation. A separate compensating plan has its own approval and must meet the existing preconditions. For reversible steps the independent observation must match the complete original state. A successful recovery closes the original and releases the locks in one transaction.
4. If the result is still ambiguous, leave it for manual reconciliation. The status port supplies no operation that can discard the attempt, retry the write, or force a lock release.

No network provider or execution port is enabled by this adapter. The tests use fixture storage, clocks and provider evidence.

```bash
node scripts/test.mjs packages/cloudflare/test/host-state
```
