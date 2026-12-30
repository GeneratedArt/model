# Optional voice input

Issue #278. The controller starts with no device. An explicit short-lived consent opens the injected capture port for artist-brief transcription. A keyboard-equivalent toggle uses the same path. The current state exposes a visible label and a polite assistive announcement. A local file picker may hand it an already-scoped ephemeral clip. The controller rejects malformed, oversized or unauthorized input before transcription.

The fixture captures three segments ending in “use red” with an alternative “use no red.” A reviewer corrects that segment, preserves the centre and outer-layer instructions, and explicitly accepts the new revision. The controller clears the ephemeral clip after processing and drops stale transcripts after discard or expiry. The test suite also checks late permission, duplicate stop, undo and denial.

```bash
node scripts/test.mjs apps/voice-input
```

Use typed input to disable the path. Device capture, a browser or desktop UI, and separately authorized hardware validation remain pending.
