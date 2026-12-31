# Intent fidelity across stages

Issue #265. Twenty-four public concept families pair typed paraphrases,
spoken-style text with a controlled number error, and a correction. The
scorer traces transcription, brief, plan, execution and edit stages. A dropped
negative or discrepant count is reported at its earliest stage even when the
render also fails. Artist-defined locks are evaluated separately.

Run `pnpm test evaluation/concept-fidelity`. Restore the reviewed correction
and rerun the same family after an edit. The fixtures include no captured
speech and grant no ASR or medium qualification.
