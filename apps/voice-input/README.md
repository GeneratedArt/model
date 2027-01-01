# Optional voice input

Issue #278. The controller starts with no device. An explicit short-lived consent opens the injected capture port for artist-brief transcription. A keyboard-equivalent toggle uses the same path. The current state exposes a visible label and a polite assistive announcement. A local file picker may hand it an already-scoped ephemeral clip. The controller rejects malformed, oversized or unauthorized input before transcription.

The fixture captures three segments ending in “use red” with an alternative “use no red.” A reviewer corrects that segment, preserves the centre and outer-layer instructions, and explicitly accepts the new revision. The controller clears the ephemeral clip after processing and drops stale transcripts after discard or expiry. The test suite also checks late permission, duplicate stop, undo and denial.

```bash
node scripts/test.mjs apps/voice-input
```

Use typed input to disable the path. Device capture, a browser or desktop UI, and separately authorized hardware validation remain pending.

## Local controls and artist approval

`recordingControls` provides push-to-talk press/release, toggle, pause and discard actions for labelled host controls. It ignores repeated presses and aborts a pending capture if the key is released before permission completes. The host can bind discard to disconnect, page closure and consent withdrawal. The included fixture has no physical capture path. The current API is an input and accessible-status controller for a host UI.

`EphemeralAudio` holds one normalized PCM buffer behind an opaque handle. The file adapter accepts standard PCM16 mono WAV at 16 kHz. It rejects unexpected headers, channels and lengths before decoding. A lease is single-use, and discard and abort zero the owned buffer immediately. Local source files remain the artist's responsibility. The host must dispose any worker-side copies when its admitted playback or transcription session ends.

`VoiceConcept` exposes a draft preview while the artist reviews uncertain segments. It accepts a particular transcript revision, then requires separate brief approval and direction selection. Typing works independently. Editing or rejecting the approved choice invalidates the session's downstream selection. A local host verifier is required before accepting any observed speech payload.

Run `node scripts/test.mjs apps/voice-input` for the cross-language fixture. It passes a synthetic PCM clip through the Python fixture boundary, corrects a number, confirms that the exclusion survives and binds a chosen concept to the exact approved revision. The numerical and visual decisions contain no raw audio.
