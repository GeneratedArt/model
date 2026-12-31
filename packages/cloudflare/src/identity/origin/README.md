# Operation origin

[#194](https://github.com/GeneratedArt/model/issues/194) adds a separate semantic check to the existing activity chain. Run the existing chain verification first. `verifyDispatch(manifest, approvedDigest, claimedDescriptor)` returns the immutable reviewed entry only if its full descriptor agrees with the claim and the snapshot authorizes the operation. A missing operation, disabled operation, or mismatch fails before credentials or transport. The local read host uses this check. Shared dispatcher and credential-broker integration belongs to their owners.

`ReceiptOrigins.verify(receipt)` checks the stored operation ID and version against the manifest digest from that receipt. The archive port returns the reviewed entries for that digest. The verifier reconstructs the manifest to check its identity. An old intent and a newer read-back are checked independently against their own snapshots. Keep the existing settlement linkage for project, target, approval and request, and the original chain and receipts.

- `verified_provider` means that the archived descriptor has the recorded identity. It does not show that an operation succeeded or that its recorded permissions are current.
- `verified_local` requires a null manifest and an exact version from an explicitly supplied local catalogue.
- `legacy` marks a chain-valid `activity-receipt/1` with no independent operation origin.
- `missing_archive` and `mismatch` supply no positive evidence. An absent archive can be restored without rewriting history.

The cache holds at most eight manifest digests for up to 60 seconds by default. Capacity and lifetime are bounded. Missing archives and mismatches are read afresh. Replace the verifier for immediate cache invalidation when an archive is withdrawn. To roll back, remove the host integration and retain the chain and archives.

```bash
node scripts/test.mjs packages/cloudflare/test/identity/origin
```
