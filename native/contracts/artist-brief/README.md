# CreativeBrief v1

Issue #261. The [wire schema](creative-brief.v1.schema.json) is generated from the same field rules as the TypeScript reader under `native/contracts/src/artist-brief/`. The schema is a contract proposal for Sessions 01 and 03.

A source carries its input mode, original language, private source digest and length. Every feature has a bounded, typed value, origin, source span and confidence status. Keep the original text at the editing boundary. Outputs consume normalized controls and span references. Geometry, count, composition, palette, timing, material, interaction, dimensions and budget have separate fields.

The deterministic parser recognizes bounded clauses in English, Spanish and French. For example, “three blue forms, keep the centre fixed, no red” yields a count of three, a blue palette, a centre lock and a red exclusion. Code-switching within the supported grammar keeps the original review language. Unknown phrases and contradictions produce a draft with a specific review question. Equivalent confirmed typed and voice text share the same semantic digest while preserving separate revision evidence. A caller intentionally approves a particular revision before downstream use. The digest checks consistency. Host authorization is separate.

```bash
node scripts/test.mjs native/contracts
```

The tests cover 36 paired language examples, the programme's folded-paper prompt, draft refusal and the generated schema. V1 is the initial version and rejects future versions until a reviewed migration exists. Roll back by continuing to use the existing typed fixture entry point in downstream consumers.

## ArtisticIntent v1

The [projection](../src/artist-brief/intent.ts) groups a validated CreativeBrief into subject, composition, appearance, affect, movement, output and interaction controls. A draft can be previewed, while an approved projection carries the exact brief approval and semantic digests. Downstream readers can use `requireArtisticIntent` to validate the wire view against the approved brief. Each represented field retains its origin, review status and exact UTF-16 span. The projection omits original text and audio.

The parser accepts additional subject, emotion, medium, material and pixel dimension clauses in the existing constrained grammar. Time and speed remain separate when an artist requests both. Unsupported phrasing remains visible for revision. Exact pixel dimensions that contradict an explicit aspect, and 2D with an explicit 3D deliverable, require a decision before approval. The optional CreativeBrief fields are additive for current readers. Consumers pinned to the earlier v1 vocabulary need to update the schema before using newly recognized fields.
