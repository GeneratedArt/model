# Offline audiovisual coding studies

Issue [#270](https://github.com/GeneratedArt/model/issues/270). The v1 closed score admits
original synthetic data, fixed visual passes, bounded frequency, gain, pan, feedback and light
controls, sample-indexed cues, and explicitly named edit boundaries. Session 09 can supply
derived resonance cues with declared observed or synthetic-presentation time. A missing cue
changes gain to silence. Source identifiers and raw sensor arrays stay with the data owner.

A candidate is tested on disposable score state. An accepted candidate can take effect only at a
declared future boundary. A refused, late or superseded candidate leaves the current scene in
place. The timeline returns split source ranges when a block crosses an update sample. The same
boundaries support rollback. The presentation view accounts for dropped frames independently of
the audio cursor.

- Hydra source describes the JavaScript visual graph and bounded feedback blend.
- SuperCollider source declares a noise resonator SynthDef and a non-realtime score for a
  separate scheduling and server host.
- Faust source describes a smoothed DSP block for a compatible compiler and offline architecture.
- Web Audio uses an actual `OfflineAudioContext` fixture. It starts with mute enabled in the
  default score. The harness explicitly renders the audible candidate to browser memory.
  A browser-only oscillator lane qualifies its own output.

The three language templates represent authored source. Their runtime performance remains
unqualified until reviewed offline execution profiles and the selected runtimes are available.
The ordinary test command `pnpm test labs/live-art-programs` checks source restrictions and
deterministic orchestration. An opt-in managed browser can also run the qualified offline audio
fixture with `GART_RUN_AV_BROWSER=1` and `GART_AV_CHROMIUM` pointing to its executable, using
an installed Playwright. The harness requires Chromium’s process sandbox and blocks page requests.
It does not request permissions or open an audio output device.

Rollback stages the previous validated score at an edit boundary. A static or muted export works
independently of live device and network profiles.
