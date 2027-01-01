# Procedural authoring

Issue [#269](https://github.com/GeneratedArt/model/issues/269). Run `pnpm test labs/procedural-authoring`.
`emitScene` emits Blender 4.3 Python for a ring lattice, terrain and ribbon. The ring also has
an editable Geometry Nodes carrier with Count, Spacing and Size inputs. The VEX 20.5 example applies
height to points supplied by a licensed Houdini scene. Its source returns an explicit host dependency
and axis conversion. Unsupported forms and versions return a loss report.

The canonical scene uses metres, right-handed Z up, linear colour roles and stable object identifiers.
For an eight-object ring with spacing 0.6 and scale 0.4, increasing scale to 0.8 changes world bounds
and retains all eight identifiers. `reviseScene` returns the inverse tied to the new digest.
`compareScene` compares captured objects in canonical space with a 0.00001 m tolerance. It checks
identity, transform, world geometry, topology and material roles.

Run the fixture source in an approved fresh Blender workspace, save the editable project and export
only fixture geometry to glTF. Capture the reopened objects and convert glTF Y up to canonical Z up
once before comparison. glTF flattens construction history and Geometry Nodes need an observed instance
identity map. Source generation, syntax checks, host execution and interchange verification have
separate evidence. The source accepts no asset paths or arbitrary node definitions.

```bash
node labs/procedural-authoring/src/experiment.ts
node labs/procedural-authoring/src/experiment.ts --glb ring > /path/outside/git/ring.glb
```

The canonical exporter uses the existing #212 GLB codec. Readback reverses the coordinate basis
once and checks the stable IDs, translations, world triangle geometry, bounds and linear material
factors. The three fixtures keep object IDs when scale changes. An inverse restores the original
GLB digest. Quad faces triangulate and the exporter supplies placeholder UVs. Geometry Nodes
history stays in the source.

The Python emitters set both preview colour and the Principled material factors. VEX is marked
`research_only` and exposes no scene or GLB export. The opt-in #212 Blender test independently
imports its own original GLB fixtures. It does not qualify execution, reopening or export of the
generated Blender Python or Geometry Nodes projects here.
