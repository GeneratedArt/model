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

```sh
node labs/live-art-programs/src/export.ts /path/to/profile-bundle
GART_CHROMIUM_PATH=/path/to/chromium node labs/live-art-programs/src/reactive-device.ts \
  /path/to/moving-cartography/sound-features.json /path/to/shader-proof
```

The bundle separates authored source, host-specific cues, sample clocks and local host detection. Hydra takes visual cues. SuperCollider receives a non-realtime score. Faust requires a host to apply sample-indexed control events. Finding an executable or a resolvable module does not qualify execution. The Node process host probe is separate from the observed Chromium `OfflineAudioContext` fixture.

The shader proof runs an authored GLSL ES fragment shader in sandboxed WebGL2 and compares every readback pixel with an independent CPU calculation. It measures the static fallback, two feature-driven frames and a repeated presentation after frame loss. The feature data contains bounded derived energies and no full PCM or capture input. The shader test does not require Hydra. Physical GPU playback, Hydra execution, SuperCollider NRT output and Faust target rendering are separate qualifications.

A delayed display frame resolves the committed audio state at its original sample. A presentation beyond the rendered cursor is explicitly unrendered. A disposed or superseded compile cannot install an edit onto a different active score. Use the original score and a cue boundary to restore a prior revision.

## Data-driven offline performance

The local fixture performance hands the visual program only a bounded sample-indexed control
timeline. Perceptual field colour encodes phase and magnitude. Geometry and particles stay
inside their own layer, with a separate uncertainty or gap treatment. The Rust audio graph
makes one original voice per layer. Stereo position and timbre are fixture choices,
and each response begins on the same sample as its visual update.

The performance exports Hydra, SuperCollider, Faust and Web Audio profiles for the first layer
as portable source and cue data. The Hydra source accepts the committed host sample through
`commitArtworkSample` for its light and feedback curves. The established host probe reports
source-only, unavailable or present-but-unmeasured status. The native movie is produced by the
local checked renderer and Rust engine. It does not depend on Hydra, SuperCollider or Faust
being present. Use the same score with mute for a silent alternative.
