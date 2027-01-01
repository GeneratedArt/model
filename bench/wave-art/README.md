# Wave geometry and sound

Issue [#228](https://github.com/GeneratedArt/model/issues/228). The editable study uses two
integer frequency ratios, relative phase, a damping coefficient, an optional Y-ratio sweep, and
a separate colour selection. The projected gesture integrates the same ramp as the audio clock.
The model uses a fixed-edge rectangle and a signed combination of sine modes. Its extracted zero
contours and gratings are original Chladni-inspired geometry. They have no measured plate calibration.

```sh
python3 -B bench/wave-art/studio.py /path/to/silent-study
python3 -B bench/wave-art/studio.py /path/to/moving-study --enable-sound --movie
python3 -B bench/wave-art/studio.py /path/to/slow-study --enable-sound --movie --fps 24 1 --slow-visual 2
```

All destinations must be new local directories. The SVG is the static alternative. The optional
movie places visual frames on a rational display clock derived from the PCM clock. A display frame
can follow a cue by one frame interval. Its timestamp and the exact audio cue remain separately
observable. The receipt includes raster frame count, decoded PCM byte identity, channel peaks,
clip count, SHA-256 and a coarse luminance-change diagnostic. Motion keeps an explicit review
requirement for flash assessment. A fixed stereo cue uses only local synthesized buffers.

Run `GART_RUN_AV_RUST=1 pnpm test bench/wave-art` with Rust available. Tests cover known 2:3
closure, symmetry, destructive cancellation, beats, invalid clocks, exact ramp samples, adaptive
subdivision, alias prefiltering, blank field refusal and independently decoded Rust PCM.
To restore a prior study, reuse its four control arguments and matching compiler revision.

## Harmonic Cartography

This second original study maps a Lissajous gesture into sample-indexed frequency, gain and azimuth cues. A bounded spectrum mask shapes the modulated oscillators, resonator and synthesized grains. The causal feature track measures four PCM bands and overall energy on a fixed sample hop. The visual lane holds the latest available measurement at each presentation timestamp. Frame loss and frame-rate changes do not feed back into the audio.

```sh
python3 -B bench/wave-art/reactive_studio.py /path/to/quiet-cartography
python3 -B bench/wave-art/reactive_studio.py /path/to/moving-cartography --sound --movie --fps 30000 1001
```

The output includes the editing graph, cue mapping, WAV, measured features, a static SVG and, when requested, an offline movie. The movie receipt independently verifies every decoded video timestamp, PCM packet timestamp and byte identity of the audio payload. The audio cue and the first display frame following it remain distinct. The visual proof requires independent flash review. Edit ratio, phase, seed, mask gains, or the graph controls and re-render. Restore the earlier graph and compiler revision to roll back. [Progress and verification](progress.md)
