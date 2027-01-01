# Historical evidence graph v1

Issue [#233](https://github.com/GeneratedArt/model/issues/233). The offline Python graph
relates works, creators, places, techniques, materials and movement terminology. Labels have
independent language tags and can resolve to several IDs. Date ranges have an explicit approximate
flag. An open-ended date can have no bounded search interval. Location tags scope a reading or
catalogue context. They carry no unrecorded claim about a maker’s nationality.

Each claim names an exact public source, revision and field or section. Object records support
only their named metadata and scope. For example, Tate’s classification of a work is evidence
about the catalogue, and a 1977 exhibition poster is evidence for that poster’s date. Historical
influence needs explicit general historical evidence and a current review. Coinciding dates do
not create an influence edge. Contested exclusive evidence blocks selection.

Research queries label source-checked passages, literature leads and contemporary interpretations.
Fact mode requires an independent current-digest review. Context-sensitive records can also require
a distinct context reviewer. The checked-in review slate is empty. Source withdrawals remove every
affected result and propagate to the original studies’ citation traces. These records authorize
bibliographic citation only. No collection images, catalogue prose bodies or private Drive material
are stored here.

```sh
python3 -B labs/viewpoint-studies/studio.py --research "Arte óptico" --language es --mode research
python3 -B labs/viewpoint-studies/studio.py --research Claude --mode facts
python3 -B labs/viewpoint-studies/test_studies.py
```

Source checks used targeted pinned Tate and Cooper Hewitt public record files, the Perseus Digital
Library’s Morgan translation of Vitruvius, and the W3C SVG repository. Several museum and scholarship
sites were inaccessible through this cloud’s network policy. Their locators remain explicitly marked
as research leads. The Drive index and authorized source material were unavailable in this workspace.

Pass a list of withdrawn source IDs from local review with `--withdrawals` or supply individual IDs
with repeated `--withdraw-source` arguments. Commit an independent
decision on an exact evidence digest only after verifying the cited section and contextual rights.
Rollback restores the earlier approved catalogue and preserves the current withdrawal list.

## Object scope, connections and use

Read object sources bind an individual work ID into the evidence digest. A plausible metadata
field from another work therefore cannot substantiate the claim. Rival supported observations
remain disputed after one source is withdrawn. The withdrawn source is omitted from receipts.
French, Spanish and Chinese labels retain the source's date bounds and approximate status.
Chinese alias matching supports complete aliases in continuous text.

`Graph.connections(name, language=..., depth=...)` returns at most two steps of existing
edges. An ambiguous label returns its possible entities. A path is never a new influence claim.
`Graph.request_use` evaluates citation separately from display, image study, transformation,
redistribution and training. This catalogue grants no asset use. A checked source can be read in
research mode; a factual citation needs an independently approved digest. The approval slate is
still empty.

The expansion adds individually pinned Tate and Cooper Hewitt records on a medieval
textile, a later medieval-themed dust jacket, Gabo's Standing Wave with both work and replica
dates, architectural documentation, a Japanese theatre poster, computer plotting and digital
typography. The W3C Web Audio API supplies a separately typed technical timing claim.
An undated ink plot remains undated and its donor entry is not an artist credit.
The Drive mount supplied no material. Direct museum and Getty resources that remain
unreachable stay listed as unverified leads. Keep the prior catalogue plus withdrawals for rollback.

## Check a supplied source snapshot

Keep public source snapshots and private evidence in a local directory outside Git.
Name a saved public source `<source-id>.source`. The loader accepts regular files only and
does not follow a symlink. It checks the full bytes against the already pinned digest and
checks the field location for object records. A changed, missing, withdrawn, disputed or
unread source leaves the verification incomplete. Textual source sections still require
a reviewer to assess the meaning of the located passage. Verification does not promote a
source-checked claim or authorize use of an artwork.

```sh
python3 -B knowledge/art-history/src/verify_history.py /private/source-snapshots \
  riley-blaze-material turner-rain-storm-date vitruvius-temple-proportion
```

With the recorded public snapshots, this returns `verified-bytes` for all three sources
and the existing `source-checked` claim state. Apply the current withdrawal list with
`--withdraw-source`. Exit 3 means at least one source could not be verified.
