# Optional voice input

Issue #278. The controller starts with no device. An explicit short-lived consent opens the injected capture port for artist-brief transcription. A keyboard-equivalent toggle uses the same path. The current state exposes a visible label and a polite assistive announcement. A local file picker may hand it an already-scoped ephemeral clip. The controller rejects malformed, oversized or unauthorized input before transcription.

The fixture captures three segments ending in “use red” with an alternative “use no red.” A reviewer corrects that segment, preserves the centre and outer-layer instructions, and explicitly accepts the new revision. The controller clears the ephemeral clip after processing and drops stale transcripts after discard or expiry. The test suite also checks late permission, duplicate stop, undo and denial.

```bash
node scripts/test.mjs apps/voice-input
```

Typed input is available independently. Separately authorized physical device validation remains pending.

## Local controls and artist approval

`recordingControls` provides push-to-talk press/release, toggle, pause and discard actions for labelled host controls. It ignores repeated presses and aborts a pending capture if the key is released before permission completes. The host can bind discard to disconnect, page closure and consent withdrawal. Fixture execution uses injected capture devices.

`EphemeralAudio` holds one normalized PCM buffer behind an opaque handle. The file adapter accepts standard PCM16 mono WAV at 16 kHz. It rejects unexpected headers, channels and lengths before decoding. A lease is single-use, and discard and abort zero the owned buffer immediately. Local source files remain the artist's responsibility. The host must dispose any worker-side copies when its admitted playback or transcription session ends.

`VoiceConcept` exposes a draft preview while the artist reviews uncertain segments. It accepts a particular transcript revision, then requires separate brief approval and direction selection. Typing works independently. Editing or rejecting the approved choice invalidates the session's downstream selection. A local host verifier is required before accepting any observed speech payload.

Run `node scripts/test.mjs apps/voice-input` for the cross-language fixture. It passes a synthetic PCM clip through the Python fixture boundary, corrects a number, confirms that the exclusion survives and binds a chosen concept to the exact approved revision. The numerical and visual decisions contain no raw audio.

## Browser and worker bindings

Use `bindPcmCapture(audio, openBrowserPcmDevice)` as the controller capture port. On a trusted browser origin it opens the microphone only for a consented start action. The AudioWorklet reads mono audio and caps the chunk queue. Capture retains at most 60 seconds of PCM. Stop, scope expiry, cancellation and device loss close the tracks and clear application-owned buffers. The optional `mountVoiceReview` component provides native, labelled keyboard controls, status announcements, segment timing, wording review, undo, discard and a typed fallback. The host supplies the consent action and a callback for the resulting **draft** artistic intent. The artist still approves the brief and selects the direction separately. The host may bind `recordingControls` for a dedicated push-to-talk control. Use `useLocalWave` with an authorized private reader so consent is checked before loading a local file.

Connect `bindSpeechWorker` from a trusted local host using the commissioning procedure in the [speech worker documentation](../../native/python/art_speech/README.md). The host supplies the currently approved capability, verifies locality independently of worker JSON, closes stdin after the PCM bytes and confirms process teardown. The bridge checks exact result identity, grant renewal/revocation, resource observations and clip identity before exposing a transcript. It holds no authority to call tools or publish work. Disable both ports to leave the typed workflow available. Device and assistive-technology qualification remain open.
