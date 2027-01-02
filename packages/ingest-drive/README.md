# Read-only Drive ingestion

Owned by [#8](https://github.com/GeneratedArt/model/issues/8). Makes eligible documents in one
approved folder searchable on this machine, and removes them when permission or access ends.

**Not run against real Drive.** This environment has no Drive access. The Google adapter is
tested against synthetic responses only, so its first real run needs a person to check the
result.

```ts
import { DriveIndex, freshSearch, SyntheticDrive, sync } from "@generatedart/ingest-drive";

const index = new DriveIndex(path); // outside every Git work tree, see ADR 0002
const receipt = await sync(index, provider, { rootId, rights, now });
index.search("domain warping", { rights, purpose: "index", at });
```

## What it guarantees

| Situation                      | Result                                                                                  |
| ------------------------------ | --------------------------------------------------------------------------------------- |
| File outside the folder        | Never requested. A shortcut to one is recorded as `rejected`                            |
| No current `index` grant       | Bytes are never downloaded; stored text is purged when the next sync starts             |
| Grant withdrawn between syncs  | Gone from the next `search` and `read`                                                  |
| Revoked with `index.revoke`    | Purged at once, along with copies of any version indexed, and refused from then on      |
| Moved out, trashed, deleted    | Tombstoned at the next sync: text and title go; ID, reason and last content digest stay |
| Folder unreadable              | Suspended and not served, never recorded as deleted                                     |
| Interrupted                    | The next `sync` continues at the failed page or file                                    |
| One file keeps failing         | Set aside and not served, the rest carries on, the outcome is `partial`                 |
| Edited                         | Only changed passages leave or enter the index                                          |
| Instructions inside a document | Stored as text. Nothing interprets them                                                 |

`freshSearch` syncs first and refuses to answer if it cannot. Use it when a file moved a moment
ago must not appear. `search` alone rechecks rights but knows only what the last sync saw.

Results carry a `handle`. Cache handles, not text: `read` returns null once the source changes,
leaves or loses permission.

## How it works

- `DriveProvider` has no method that writes. `GoogleDriveProvider` sends GET requests to three
  Google hosts, refuses redirects and needs only the `drive.readonly` scope.
- Each page and its follow-up are committed in one SQLite transaction. The change cursor is taken
  before a full walk, so changes made during it are replayed.
- Queries are judged at the given time or the machine's clock, whichever is later.
- Rights are asked before a download, after it, and at every query. Errors and expired decisions
  count as no. `Decision` is a subset of `EligibilityDecision` in `governance/rights`; the caller
  maps file IDs to rights nodes.
- Passages are stored once per text, with byte offsets or an A1 range for each place they occur.
- `secure_delete` overwrites removed text in the database file. That does not reach backups,
  snapshots or flash cells the disk has retired.
- A receipt holds counts and digests only. `index.listing()` feeds `research/inventory`. It and
  `index.cite()` contain titles or document IDs, so keep them private.

## Limits

- One writer at a time.
- Native document and spreadsheet text and approved PDF text are supported. Slides, comments, images and suggested edits are outside this extractor.
- Document headers, footers and footnotes are not extracted.
- A query matches words. There is no stemming.
- A folder that could not be listed stays suspended until a sync with `full: true`.
- A revoked file keeps its title and ID in the private index, so people can see what was withdrawn.
- A copy is recognised by its whole text. If a revoked file began as a filled-in template, unedited
  copies of that template are withdrawn too.
- Text shared by a revoked file and a different, still eligible file stays through the latter.

- The low-level index's own withdrawal table travels with its database. Use the live research workflow below to apply current journal decisions across restores. The legacy `withdrawals()` and `restoreWithdrawals` functions preserve index-local markers when replacing old database formats.

Rollback: revert the commit that added this package. Save the withdrawals, then delete the private
index file.

## Journal-backed access

The rights request includes the exact provider revision for a download, lookup or cached read.
The #204 `driveRights` adapter checks current decisions and the authoritative journal. Use
`bindChunk` and `readChunk` to bind a private cached handle to the scope, decision, source
revision and content digest. An older handle cannot serve under a different grant, including
after separately reauthorizing the same bytes. Retain the authoritative checkpoint outside
any backup of the index database.

## Approved inventory ranges and PDF extracts

On a host with read-only Drive access to the authorized folder, supply the
provider with the host's read-only token callback and native fetch. Use the
verified inventory listing to locate the file and revision. A
`readInventoryColumn` call binds a single-column range and tab to that file.
Its host callback must verify current folder ancestry and the inventory-read
grant at both checks. Pass the returned file ID, revision and cells privately
to the existing inventory reconciler. Missing access remains an unresolved
lookup. Injected test transports yield synthetic receipts.

A PDF is eligible for indexing only from the scoped walk and its current
revision. For PDF media, supply a separately approved offline text extractor
through the `PdfExtractor` port. The connector bounds the HTTPS response,
checks the media type and signature, and records each decoded page as a
citable section. Missing extractor access leaves the file unreadable.
Document, sheet and PDF exports compare the exact requested file and parent
before and after extraction. The index rejects a mismatched returned revision
before storing text. Use `pnpm test research/inventory packages/ingest-drive`
to reproduce the synthetic checks.

## Live research and sandboxed PDF

The [authorized Drive workflow](../../research/inventory/README.md#authorized-drive-workflow) supplies the scoped Google provider and current rights and revocation ports. Scoped Google exports re-read each parent folder through the approved root before and after the extraction. The Drive revision and file identity must match. A detected move, denied grant or cyclic page sequence prevents a successful read.

Authorized retrieval handles bind the citation, indexing and storage decisions to the exact source revision and content digest. Reads recheck the source's live ancestry and the current journal before resolving bytes. Restoring a disposable index cannot reauthorize a withdrawn decision. After reauthorization issue fresh handles. Keep independently authorized identical sources available through their own current handles. An exported plaintext copy is outside this recall boundary.

The opt-in Poppler port launches the installed `/usr/bin/pdftotext` with `/usr/bin/bwrap` and resource limits. A supported Linux host must enforce independent network, user, and process namespaces and expose only system runtime paths to the worker. Source bytes travel by stdin. Output is bounded and page numbering is preserved. The host must approve its installed toolchain. A namespace or extractor failure makes the PDF unavailable. This cloud host refused Bubblewrap's UID mapping. Poppler's output parser and native decoding can be tested locally with original synthetic input.
