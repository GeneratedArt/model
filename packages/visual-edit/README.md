# Localized visual edits

Issue #209. The synthetic evaluator looks for more negative space inside a marked region. It branches only over unlocked parameter values and evaluates decoded CPU pixels at one declared frame. Successful variants preserve every pixel in a separately locked region and satisfy a caller-supplied tolerance for changes outside the marked region.

The fixture tests compare zero edit, an equal-attempt seeded random baseline and bounded endpoint search across twelve studies. A requested gain over a fully locked image is infeasible. Output includes a base digest, measured bounds, change recipe and inverse. It presents at most four distinct decoded variants for artist selection.

```bash
node scripts/test.mjs packages/visual-edit
```

This metric measures background coverage. Subjective composition, texture and preference remain separate artist judgments. Discard proposed branches to roll back or use the inverse after an accepted edit.
