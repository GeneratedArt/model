# Drive inventory reconciliation

Owned by [#3](https://github.com/GeneratedArt/model/issues/3). Reconciles what was observed in
the approved Drive tree with the historical register, and says what could not be checked.

**The real inventory has not been verified.** On 2026-12-24 both approved folders answered
unauthenticated requests with HTTP 401 and this environment has no Drive connector. The table
lists the historical claims. None of them is a finding.

| Historical claim                   | Status       | What is known                                        |
| ---------------------------------- | ------------ | ---------------------------------------------------- |
| 60 native documents                | not verified | nothing read                                         |
| 2 spreadsheets                     | not verified | nothing read                                         |
| 174 catalogue techniques, B6:B179  | not verified | the range spans 174 rows; blanks and repeats unknown |
| 250 AI models, B8:B257             | not verified | the range spans 250 rows; blanks and repeats unknown |
| CI-01 to CI-42, two separate lists | not verified | nothing read                                         |
| Authoritative register             | not located  | `PENDING_REGISTER_LOOKUP`                            |

This package is not a register. It produces a private staging file that points at one.

## Use

```bash
node research/inventory/src/cli.ts research/inventory/fixtures/synthetic-observation.json
```

That prints totals for the synthetic example. With a second argument, the CLI stages the full
inventory in that private directory and reconciles the next run against it. A directory inside a
Git work tree is refused.

An observation is JSON in the shape of `InventoryInput` in [`src/types.ts`](src/types.ts):
a folder listing, one entry per sheet range, the register, the numbered lists and any
attestations. `packages/ingest-drive` produces the listing.

## Rules

- **A failed read is not an empty result.** Counts become `not_verified` with a reason. Records
  seen earlier stay and are marked `unreadable`.
- **Absence needs a complete walk.** A file is only `left_approved_tree` when every page was read.
- **Identity.** A file is its provider ID, so renames and moves keep the record. A row is its text
  and occurrence, so inserting a row above it keeps the record. A blank is its cell.
- **Duplicates.** Files are duplicates only when an export digest matches. A shared title is
  listed as unresolved. A repeated name inside one range is a duplicate row.
- **Dispositions** are `accepted`, `duplicate`, `pending`, `superseded` and `excluded`. Nothing is
  accepted while the register is unavailable.
- **States are independent.** Discovered, verified, rights-qualified, indexed, evaluated and
  approved each need their own attestation for one exact version. A new revision makes them
  `stale`. Approval needs current verification and rights, and an approver who did not verify.
- **Lists stay separate.** The two CI lists are compared, never merged.

`publicSummary` returns totals only. It numbers ranges and lists, because their names come from
private documents, and replaces any status it does not know with `other`. The staged file holds titles and identifiers and must never
be committed.

## Authorized Drive workflow

The live command requires the canonical GeneratedArt folder ID supplied by the operator and a short-lived OAuth access token with `https://www.googleapis.com/auth/drive.readonly`. The token identity needs read access to that folder. Prefer a dedicated reader with access limited to the approved material. For a shared drive, also supply its approved shared-drive ID to scope the Drive listings and change feed. The host needs HTTPS access to `www.googleapis.com`, `docs.googleapis.com` and `sheets.googleapis.com`.

Put the token, profile, graph, bindings, and optional inventory recipe in owner-only files outside Git. Keep the journal and its trusted checkpoint in independent private directories outside the disposable index directory. Open an existing journal and its existing trusted checkpoint for this project. The command creates no rights grants. Record withdrawals and reauthorizations in the authoritative journal using the existing [replay interface](../../governance/revocation-replay/README.md).

```json
{
  "version": 1,
  "project": "generatedart-research",
  "rootId": "<authorized-folder-id>",
  "credentialFile": "/private/drive/access-token",
  "indexDirectory": "/private/drive-cache",
  "journalFile": "/private/drive-journal/revocations.sqlite",
  "checkpointDirectory": "/private/drive-witness",
  "rightsGraphFile": "/private/drive/rights.json",
  "bindingsFile": "/private/drive/bindings.json",
  "inventoryRecipeFile": "/private/drive/inventory-recipe.json"
}
```

Omit `inventoryRecipeFile` for the first inventory walk. It writes the private folder listing and keeps `PENDING_REGISTER_LOOKUP` until an operator identifies the existing canonical register. The optional profile fields are `sharedDriveId` and `"pdf": "poppler"`. Enable PDF only after approving the offline Poppler profile described in the [ingestion runbook](../../packages/ingest-drive/README.md).

Bindings name the provider `fileId`, exact `revision`, rights graph `rightsNode`, one reviewed `topic` and a `decisions` object mapping purpose names to current journal decision IDs. Use the approved folder ID as the journal grant scope. The profile checks `store` for private retention, `index` for indexing, `evaluate` for historical inventory extraction, and `cite` for retrieval. The rights graph and journal must both authorize each use. Topics are artistic techniques, generative algorithms, mathematics, graphics, creative coding, art history, architecture, sensor data, machine learning and platform engineering. Use each topic's lowercase hyphenated label in the bindings.

The recipe takes `catalogue` and `aiModels` file IDs and tabs. Their historical ranges are fixed at B6:B179 and B8:B257. Supply exactly two independent `priorities` sources. Each uses `kind: "column"` with a file ID, tab and A1 range, or `kind: "document"` with a file ID and exact tab. Set `register` to null while lookup is pending. Once the canonical spreadsheet is identified, point `register.historicalIds` to its identifier column. Optional `fileIds` and `supersededBy` columns must use the same file, tab and row bounds. The private reconciliation records the register revision, reports gaps, and compares the two CI lists independently.

```bash
node research/inventory/src/drive-cli.ts inventory "$PRIVATE_DRIVE_PROFILE"
node research/inventory/src/drive-cli.ts sync "$PRIVATE_DRIVE_PROFILE"
node research/inventory/src/drive-cli.ts query "$PRIVATE_DRIVE_PROFILE" "$PRIVATE_QUERY_FILE"
```

The query command reports counts of excerpts successfully resolved through the live folder and rights checks. In an embedding, call `researchWorkspace.query` to obtain private handles and `read` to resolve them. Keep one writer for the disposable index. Preserve the authoritative journal and checkpoint during rollback and restore.

In this cloud workspace the approved folder ID, scoped Drive access token, and network access to the three APIs are unavailable. A read-only local export with source IDs, ancestry, revision metadata and verified usage grants can feed the existing inventory CLI. A static export does not establish current Drive access for live retrieval.

## Repeated page reconciliation

A repeated page with identical file metadata contributes one observation. Conflicting readings
of the same provider ID mark the listing incomplete and keep a previously observed record
unreadable until it is reconciled. A file with only contested register mappings stays pending.
Sheet row identity survives moves within a range. A revised sheet changes the evidence digest
even when the cell text stays the same.

Run `pnpm test research/inventory packages/ingest-drive` for pagination and revision checks.
The current cloud session has no authorized Drive connector or mounted export. The canonical
register and live counts retain their pending status.

A range read is counted only when its revision and file ancestry match the listing and the
file and its ancestors are readable. Stale or denied range bytes cannot become current rows.
A narrow reread only supersedes previously staged rows inside its exact column and row bounds.
