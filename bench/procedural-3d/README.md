# Procedural 3D interchange

Issue [#212](https://github.com/GeneratedArt/model/issues/212). Run `pnpm test bench/procedural-3d`.
The original studies cover a sweep, lathe, displaced surface and repeated instanced field. Meshes carry
triangle indices, normals, UVs and bounds with a right-handed Y-up metre basis. Roughness, metallic and
base colour use glTF linear material factors. The importer refuses inverted winding, invalid indices,
UV seam-crossing triangles, unsupported extensions and external buffers.

The GLB subset keeps semantic IDs, translations and shared mesh payloads. Version 1 accepts one
embedded binary buffer with bounded accessors and indexed triangles. Procedural construction, scene
lighting and camera decisions stay in the editable source and produce a loss report for interchange.
Morphs and animation require a separate profile.

For the opted-in original Blender import fixture, run `GART_RUN_SPATIAL_BLENDER=1 pnpm test bench/procedural-3d`
on a host with Blender. The check independently observes imported identity, rescaled world bounds,
triangles and material factors. Retain the source parameters and previous GLB digest for rollback.

The restricted profile now also accepts a Y-axis node rotation, explicit tangent frames and canonical, opaque sRGB PNG in a base-colour texture slot. The original untextured subset and its bytes are preserved. Linear base-colour factors, roughness and metallic coefficients remain separate from the texture transfer. `wovenTexture` authors a bounded texture from linear colours and encodes sRGB samples. An external image URI, compressed image, incorrect transfer, invalid tangent or unsupported rotation has a separate refusal. The image is checked at no more than 128 × 128 pixels before decoding. A glTF camera, lights, arbitrary texture extension and animation remain outside this profile.

A coordinate or index refusal names the failed rule. For a damaged index triplet with the original vertex layout intact, regenerate the procedural recipe, replace that triangle from its authored indices and rerun mesh validation. The repair fixture checks that the neighbouring indices and vertex channels survive.

`cutaway(parts, z)` clips original triangle data in world space. Interpolated normals and UVs preserve continuity. The cut is open. Tangents for clipped parts can be derived again from the output surface. `foldedPanel` uses an analytic height field, so the ornament remains editable and has no folded-over XY coordinates.

```bash
node labs/architectural-forms/src/study.ts /tmp/original-pavilions
GART_RUN_SPATIAL_BLENDER=1 pnpm test bench/procedural-3d labs/concept-scenes labs/architectural-forms
blender -b --factory-startup --disable-autoexec --python-exit-code 5 \
  --python bench/procedural-3d/test/render-study.py -- \
  /tmp/original-pavilions/parametric.glb /tmp/original-lighting-proof
```

The Blender command is for the original synthetic exports. It checks the asset digest and scene identifiers, then renders two orbit views, a walkthrough checkpoint and an ambient-only comparison in Cycles CPU. The opt-in fixture also resets and imports twice to check that scene resources do not accumulate. The receipts distinguish submitted geometry and texture counts, measured process memory and CPU rendering. Draw calls in the GLB receipt are potential submissions. GPU draw counts and device disposal remain unverified. Keep the prior editable mesh and material together for rollback.
