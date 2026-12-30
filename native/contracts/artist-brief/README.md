# CreativeBrief v1

Issue #261. The [wire schema](creative-brief.v1.schema.json) is generated from the same field rules as the TypeScript reader under `native/contracts/src/artist-brief/`. The schema is a contract proposal for Sessions 01 and 03.

A source carries its input mode, original language, private source digest and length. Every feature has a bounded, typed value, origin, source span and confidence status. Keep the original text at the editing boundary. Outputs consume normalized controls and span references. Geometry, count, composition, palette, timing, material, interaction, dimensions and budget have separate fields.

The deterministic parser recognizes bounded clauses in English, Spanish and French. For example, “three blue forms, keep the centre fixed, no red” yields a count of three, a blue palette, a centre lock and a red exclusion. Code-switching within the supported grammar keeps the original review language. Unknown phrases and contradictions produce a draft with a specific review question. Equivalent confirmed typed and voice text share the same semantic digest while preserving separate revision evidence. A caller intentionally approves a particular revision before downstream use. The digest checks consistency. Host authorization is separate.

```bash
node scripts/test.mjs native/contracts
```

The tests cover 36 paired language examples, the programme's folded-paper prompt, draft refusal and the generated schema. V1 is the initial version and rejects future versions until a reviewed migration exists. Roll back by continuing to use the existing typed fixture entry point in downstream consumers.
