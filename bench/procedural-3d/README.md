# Procedural 3D interchange

Issue [#212](https://github.com/GeneratedArt/model/issues/212). Run `pnpm test bench/procedural-3d`.
The original studies cover a sweep, lathe, displaced surface and repeated instanced field. Meshes carry
triangle indices, normals, UVs and bounds with a right-handed Y-up metre basis. Roughness, metallic and
base colour use glTF linear material factors. The importer refuses inverted winding, invalid indices,
UV seam-crossing triangles, unsupported extensions and external buffers.

The GLB subset keeps semantic IDs, translations and shared mesh payloads. Version 1 accepts one
embedded binary buffer with bounded accessors and indexed triangles. Procedural construction, scene
lighting and camera decisions stay in the editable source and produce a loss report for interchange.
Textures, tangents, morphs and animation require a separate profile.

For the opted-in original Blender import fixture, run `GART_RUN_SPATIAL_BLENDER=1 pnpm test bench/procedural-3d`
on a host with Blender. The check independently observes imported identity, rescaled world bounds,
triangles and material factors. Retain the source parameters and previous GLB digest for rollback.
