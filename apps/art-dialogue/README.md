# Conversational art editing

Issue #264. A revision carries its selected direction, approved brief, seed and optional manual-code region digests. “Keep the centre fixed, slow the outer layers and use no red” proposes a scoped edit. Accepting it changes outer speed and the palette exclusion, while the centre, subject count, existing colours and duration remain intact. Undo restores the prior controls and seed.

```bash
node apps/art-dialogue/src/demo.ts
node scripts/test.mjs apps/art-dialogue
```

The fixture demo prints distinct alternatives, the proposed diff, one video plan and the restored controls. Branch comparison and selective merging detect overlapping edits and hand-edited source. “Second” is resolved against a current visible revision. A stale selection or late preview cannot replace the current one. The application stores no raw audio. Higher-level rendering and source mutation remain behind their existing permissions. Drop the in-memory session to discard its editing history.

`history()` exposes versioned revision and parent IDs, hashed branch IDs, selection and source-region digests and seeds for replay by a trusted caller. Starting a new preview clears the prior display token. Switching branches or forgetting the session cancels pending work. A late cancellation can only affect the attempt that issued it.
