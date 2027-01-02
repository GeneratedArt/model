# Offline artist synthesis

Issue [#220](https://github.com/GeneratedArt/model/issues/220). The standalone Rust 2021 crate renders
original fixtures into mono or stereo sample buffers and PCM WAV. A versioned score specifies voice
lifetime, amplitude, pan, phase, frequency, attack and release. A cue changes a control at an integer
sample and can specify a linear ramp. Frequency changes preserve oscillator phase. Additive and
wavetable harmonics stay below 45% of sample rate, including cue endpoints.

A seeded noise source drives a stable rotating-pole resonator bank. Grains read a synthesized
periodic table through finite windows with bounded overlap. The engine allows up to 12 voices, eight
partials or modes per oscillator, eight overlapping grains per voice and 4096 frames per block.
Score validation caps total work and duration. An 8 Hz DC blocker, conservative mix controls and
bounded peak protection operate before 16-bit encoding. Equal-power stereo panning is also the
fallback for an azimuth cue. Front/back and elevation require another spatial model.

Block rendering, cancellation with a short fade, exact replay seeking and presentation clock
conversion use integer samples. Seeking replays the bounded score from sample zero. Tests use two
sample rates and cover muted silence, seam endpoints, digital peak and DC behavior, pitch, pan,
unstable resonators, voice overflow, repeated output and cancellation.

Run `cargo test --locked --offline --manifest-path native/rust/art-audio/Cargo.toml`. From the
repository root, use `python3 -B bench/wave-art/studio.py /path/to/new-study` for a silent fixture
and cue report. `--enable-sound` writes original non-musical tones and textures for offline
inspection. No live device is opened. Digital level is a rendering observation.

Rollback uses the previously reviewed score and fixture compiler revision.

## Editable graph

The offline graph uses a closed, line-based v1 format. Blank lines and lines beginning with `#` are ignored. Numbers are ASCII decimals. The score starts with an integer sample clock.

```text
art-audio/graph-v1
clock 48000 9600 stereo 1254
spectrum 1024 160 1450 115 0.185 0.78
voice 1 0 9600 240 240 240 0 -0.5 0.21 am 32 0.4 1:0.8
voice 2 0 9600 240 240 440 0 0.6 0.19 fm 28 16 1:0.8
cue 4800 1 azimuth 52 800
```

- A clock declares sample rate, frame count, layout and seed. The optional spectrum declares window length, passband low and high in Hz, transition width in Hz, outside gain and wet fraction. It precedes all voices.
- A voice declares ID, start and exclusive end samples, attack and release durations in samples, carrier Hz, phase in cycles, pan in `[-1,1]`, gain and operator arguments. `additive` and `wavetable` accept `harmonic:weight` pairs. `noise` has no trailing arguments. `resonator` takes radius and modes. `grains` takes duration in samples, rate Hz and synthesized source harmonics. `am` takes modulator Hz and depth. `fm` takes modulator Hz and peak deviation Hz. Both take carrier harmonics.
- A cue declares sample, voice ID, control, value and ramp duration in samples. Sort by sample, voice, then frequency, gain and pan. Azimuth in degrees resolves to equal-power stereo pan. Elevation, distance and HRTF remain outside this stereo profile.

The spectral stage uses a Hann window, half-window overlap and normalized recombination. It applies a symmetric, smoothly tapered frequency mask to original synthesized PCM. Spectral jobs are limited to twelve seconds at mono or stereo. FM limits each partial's modulation index to two and reserves ten sidebands before the design ceiling. Higher-order energy is not exactly zero. The final waveform receives a fade and peak protection. The receipt separates source and output limiting. Seeking in the spectral result uses the prepared PCM clip because the transform analyzes overlapping windows. Tests compare AM and FM sidebands with independent coefficients and verify unity-mask reconstruction, stopband attenuation and refusal of invalid controls.

```sh
cargo run --release --locked --offline --manifest-path native/rust/art-audio/Cargo.toml -- \
  --graph score.txt output.wav 509 synthesize
```

Use `mute` for exactly silent samples. The path must be new. A previous approved graph is sufficient to replay or roll back. Digital peaks measure the rendered waveform only.

`generatedart-art-audio --clock 48000 30000 1001 90` returns the exact 91 sample
boundaries for the offline sensor score. The final boundary is 144144. Frame starts round down.
`sample_at_observation` rounds availability up after applying the complete rational time scale
so an observation cannot drive an earlier sample. Both operations use integer intermediates
and are checked before producing a score or reserving output.
