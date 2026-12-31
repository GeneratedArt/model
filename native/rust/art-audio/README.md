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
