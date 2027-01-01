# Visual program v1

Issue #201. A validated program is a closed, topologically ordered graph of bounded operators. Coordinates are CSS pixels from the top left, increasing right and down. Depth is positive toward the viewer. Angles are degrees, time is an explicit zero-based frame number, and foreground RGBA uses straight alpha on an opaque sRGB ground.

`program.ts` defines arity, argument units and ranges. It checks dependency order and caps estimated mark count and work before rendering. Random generators take a named independent stream derived from the explicit program seed. The kernel supports fields, particles, sampling, transforms, material, masking, ordered blending, fixed-step animation, explicit pointer input and bounded echoes. It evaluates data rather than supplied source text.

An artist edit names the base graph digest, a parameter, its old value and its new value. The evaluator preserves locked controls, palette, output dimensions and topology. Apply an edit to a ring's radius and unrelated streams stay identical. Applying its inverse restores the previous graph digest. A changed base or unit mismatch is refused.

```bash
node scripts/test.mjs packages/visual-program
```

A fixture CPU rasterization uses a further pixel-work ceiling. Browser output must be verified in the target profile. To roll back, restore the validated prior graph or apply the recorded inverse.

`serializeProgram` and `parseProgram` provide a JSON interchange with stable graph identity. The graph reader requires dense data arrays and plain data records. The two-layer mask fixture narrows the visible field while leaving the source stream and locked focal mark unchanged, including after a seed change. The diff reports the mask, blend and output. A palette substitution needs a structural revision outside the parameter edit.
