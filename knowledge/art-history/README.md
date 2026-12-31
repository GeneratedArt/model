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
