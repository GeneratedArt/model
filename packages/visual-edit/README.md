# Localized visual edits

Issue #209. The synthetic evaluator looks for more negative space inside a marked region. It branches only over unlocked parameter values and evaluates decoded CPU pixels at the requested frame and up to seven optional checkpoints. Successful variants preserve every pixel in a separately locked region and satisfy the caller's tolerance outside the marked region at each checkpoint.

The fixture tests compare zero edit, an equal-attempt seeded random baseline and bounded endpoint search across twelve studies. A requested gain over a fully locked image is infeasible. Output includes a base digest, measured bounds, change recipe and inverse. It presents at most four distinct decoded variants for artist selection.

```bash
node scripts/test.mjs packages/visual-edit
```

This metric measures background coverage. Subjective composition, texture and preference remain separate artist judgments. Discard proposed branches to roll back or use the inverse after an accepted edit.

`refineFromReference` accepts authorized, same-size RGBA8 pixels with an exact raster digest. It extracts the background-coverage difference inside the marked region. It returns a target and proposals with measured deltas, no reference buffer. The studio fixture can use that target to slow the outer layers and undo the result with an inverse edit. A revoked grant, stale graph, invalid digest or exhausted search budget cannot apply an edit.
