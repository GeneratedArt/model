# 0003 — Evidence stays local, with a second local copy

Status: proposed, 2026-12-24. Issue #19.

## Decision

Do not replicate private evidence to Cloudflare. Keep the local store from [ADR 0002](0002-private-storage.md) and copy it to a second folder on separate, encrypted media, using the authenticated checkpoint from `labs/evidence-sync`.

Keep the last checkpoint head and the revocation list apart from that copy. Without them a restore cannot tell an old backup from a current one.

## Why

The simulation restored the same claims from a folder as from the remote. The remote adds one benefit: a copy in another place that needs nobody to carry a disk. It also adds a credential, a third party that can read the bytes, and four services that cannot share a transaction.

| Loss                      | Local store only | Plus second folder             | Plus remote                    |
| ------------------------- | ---------------- | ------------------------------ | ------------------------------ |
| Damaged file              | Detected, lost   | Restored                       | Restored                       |
| Disk failure              | Lost             | Restored                       | Restored                       |
| Site loss                 | Lost             | Only if the media is elsewhere | Restored                       |
| Backup rolled back        | Not applicable   | Detected with the local head   | Detected with the local head   |
| Revoked content in a copy | One place        | Two places                     | Also provider history, unknown |
| Credential leaked         | Not applicable   | Not applicable                 | Evidence exposed               |

## Cost

Calls are counted in the simulation. Prices are from Cloudflare's public documentation, read 2026-12-24. This is not a bill or a quote.

For N blobs, a first backup takes N + 1 object writes, N object reads, 3N + 1 table rows and 3N queue operations. An unchanged backup takes 1 object read, and 1 more for each withdrawn artifact, to check that it is gone. A restore takes N + 1 object reads.

| Item                | Included each month        | Beyond that                                                               |
| ------------------- | -------------------------- | ------------------------------------------------------------------------- |
| R2 Standard storage | 10 GB                      | $0.0185 per GB for subscriptions from 2027-01-01, $0.015 before that date |
| R2 writes           | 1 million                  | $4.50 per million                                                         |
| R2 reads            | 10 million                 | $0.36 per million                                                         |
| D1 rows written     | 50 million on Workers Paid | $1.00 per million                                                         |
| Queue operations    | 1 million                  | $0.40 per million                                                         |

At the 2027 rate, 100 GB costs about $1.67 a month in storage and 1,000 GB about $18.32. Below roughly 330,000 new blobs a month, operations stay within the included amounts. **Price is not the obstacle.**

## Unresolved

- **Volume.** Nobody has measured how much evidence there is, so the monthly cost is unknown.
- **Plan.** Whether the account is on Workers Paid was not checked.
- **Rows.** D1 also bills index rows and rows read, which the simulation does not count.
- **Access.** Both product Workers that were read bind the same `generatedart-assets` bucket and `generatedart` database (website `363e142`, `workers/api/wrangler.toml`, `workers/capture/wrangler.toml`). Evidence must not go there. A separate bucket, database and credential do not exist.
- **Reading by the provider.** Encryption before upload, and who holds the key, are not designed.
- **Deletion.** Whether deleting an object or row also removes it from provider history was not established. Consent withdrawal depends on it.
- **The historical R2 proposal** and the two runbooks named in #19 could not be read from this session, so they are not compared here.

## Revisit when

All of these hold: evidence must survive the loss of the site or be shared between machines, its volume is measured, uploads are encrypted with a locally held key, deletion is settled with the rights owner, and the owner approves separate resources. That is a new decision. This one authorises no provisioning.
