use std::f64::consts::{FRAC_PI_4, PI, TAU};

use crate::{Oscillator, Tone, Voice, MAX_GRAINS};

const TABLE: usize = 1024;

#[derive(Clone)]
struct Random(u64);

impl Random {
    fn next(&mut self) -> f64 {
        // Artist-seeded LCG with a permutation of the high bits. Every u64 seed is valid.
        self.0 = self
            .0
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        let x = self.0 ^ (self.0 >> 21);
        ((x >> 11) as f64) / (1_u64 << 53) as f64
    }

    fn signed(&mut self) -> f64 {
        2. * self.next() - 1.
    }
}

fn table(tones: &[Tone]) -> Vec<f64> {
    (0..TABLE)
        .map(|i| additive(tones, i as f64 / TABLE as f64))
        .collect()
}

fn additive(tones: &[Tone], phase: f64) -> f64 {
    tones
        .iter()
        .map(|t| t.weight * (TAU * f64::from(t.harmonic) * phase).sin())
        .sum()
}

fn lookup(data: &[f64], phase: f64) -> f64 {
    let at = phase * TABLE as f64;
    let i = at.floor() as usize % TABLE;
    let v = data[i];
    v + (data[(i + 1) % TABLE] - v) * at.fract()
}

#[derive(Clone, Copy)]
struct Grain {
    phase: f64,
    age: u32,
}

#[derive(Clone, Copy)]
struct Mode {
    re: f64,
    im: f64,
}

enum Kernel {
    Additive(Vec<Tone>),
    Wavetable(Vec<f64>),
    AmplitudeMod {
        tones: Vec<Tone>,
        rate_hz: f64,
        depth: f64,
        phase: f64,
    },
    FrequencyMod {
        tones: Vec<Tone>,
        rate_hz: f64,
        deviation_hz: f64,
        phase: f64,
    },
    Noise,
    Resonator(Box<([Mode; 8], Vec<Tone>, f64)>),
    Grains {
        buffer: Vec<f64>,
        live: [Option<Grain>; MAX_GRAINS],
        length: u32,
        period: u32,
        countdown: u32,
        levels: f64,
    },
}

#[derive(Clone, Copy)]
pub(crate) struct Ramp {
    value: f64,
    target: f64,
    left: u32,
    step: f64,
}

impl Ramp {
    pub(crate) fn new(value: f64) -> Self {
        Self {
            value,
            target: value,
            left: 0,
            step: 0.,
        }
    }

    pub(crate) fn set(&mut self, value: f64, duration: u32) {
        self.target = value;
        self.left = duration;
        if duration == 0 {
            self.value = value;
            self.step = 0.;
        } else {
            self.step = (value - self.value) / f64::from(duration);
        }
    }

    fn sample(&mut self) -> f64 {
        let v = self.value;
        if self.left > 0 {
            self.left -= 1;
            self.value = if self.left == 0 {
                self.target
            } else {
                self.value + self.step
            };
        }
        v
    }
}

pub(crate) struct VoiceState {
    kernel: Kernel,
    phase: f64,
    random: Random,
    pub(crate) frequency: Ramp,
    pub(crate) pan: Ramp,
    pub(crate) gain: Ramp,
}

impl VoiceState {
    pub(crate) fn new(voice: &Voice, rate: u32, seed: u64) -> Self {
        let kernel = match &voice.oscillator {
            Oscillator::Additive(tones) => Kernel::Additive(tones.clone()),
            Oscillator::Wavetable(tones) => Kernel::Wavetable(table(tones)),
            Oscillator::AmplitudeMod {
                tones,
                rate_hz,
                depth,
            } => Kernel::AmplitudeMod {
                tones: tones.clone(),
                rate_hz: *rate_hz,
                depth: *depth,
                phase: 0.,
            },
            Oscillator::FrequencyMod {
                tones,
                rate_hz,
                deviation_hz,
            } => Kernel::FrequencyMod {
                tones: tones.clone(),
                rate_hz: *rate_hz,
                deviation_hz: *deviation_hz,
                phase: 0.,
            },
            Oscillator::Noise => Kernel::Noise,
            Oscillator::Resonator { modes, radius } => Kernel::Resonator(Box::new((
                [Mode { re: 0., im: 0. }; 8],
                modes.clone(),
                *radius,
            ))),
            Oscillator::Grains {
                duration_frames,
                rate_hz,
                source,
            } => {
                let period = (f64::from(rate) / rate_hz).round() as u32;
                Kernel::Grains {
                    buffer: table(source),
                    live: [None; MAX_GRAINS],
                    length: *duration_frames,
                    period,
                    countdown: 0,
                    levels: f64::from(duration_frames.div_ceil(period)),
                }
            }
        };
        Self {
            kernel,
            phase: voice.phase_cycles.rem_euclid(1.),
            random: Random(seed ^ u64::from(voice.id).wrapping_mul(0x9e3779b97f4a7c15)),
            gain: Ramp::new(voice.gain),
            pan: Ramp::new(voice.pan),
            frequency: Ramp::new(voice.frequency_hz),
        }
    }

    pub(crate) fn sample(&mut self, rate: u32, envelope: f64) -> (f64, f64) {
        let frequency = self.frequency.sample();
        let pan = self.pan.sample();
        let gain = self.gain.sample();
        let mut delta = frequency / f64::from(rate);
        let wave = match &mut self.kernel {
            Kernel::Additive(tones) => additive(tones, self.phase),
            Kernel::Wavetable(data) => lookup(data, self.phase),
            Kernel::AmplitudeMod {
                tones,
                rate_hz,
                depth,
                phase,
            } => {
                let envelope = 1. - *depth * 0.5 * (1. - (TAU * *phase).sin());
                *phase = (*phase + *rate_hz / f64::from(rate)).fract();
                additive(tones, self.phase) * envelope
            }
            Kernel::FrequencyMod {
                tones,
                rate_hz,
                deviation_hz,
                phase,
            } => {
                delta += *deviation_hz * (TAU * *phase).sin() / f64::from(rate);
                *phase = (*phase + *rate_hz / f64::from(rate)).fract();
                additive(tones, self.phase)
            }
            Kernel::Noise => self.random.signed(),
            Kernel::Resonator(bank) => {
                let (states, modes, radius) = bank.as_mut();
                let drive = self.random.signed() * (1. - *radius);
                let mut output = 0.;
                for (state, tone) in states.iter_mut().zip(modes) {
                    let (sin, cos) = (TAU * delta * f64::from(tone.harmonic)).sin_cos();
                    let re = *radius * (state.re * cos - state.im * sin) + drive;
                    let im = *radius * (state.re * sin + state.im * cos);
                    *state = Mode { re, im };
                    output += tone.weight * im;
                }
                output
            }
            Kernel::Grains {
                buffer,
                live,
                length,
                period,
                countdown,
                levels,
            } => {
                if *countdown == 0 {
                    if let Some(slot) = live.iter_mut().find(|g| g.is_none()) {
                        *slot = Some(Grain {
                            phase: (self.phase + self.random.next()).fract(),
                            age: 0,
                        });
                    }
                    *countdown = *period;
                }
                *countdown -= 1;
                let mut output = 0.;
                for slot in live.iter_mut() {
                    if let Some(g) = slot {
                        let window = (PI * f64::from(g.age) / f64::from(*length - 1))
                            .sin()
                            .powi(2);
                        output += window * lookup(buffer, g.phase);
                        g.age += 1;
                        g.phase = (g.phase + delta).fract();
                        if g.age == *length {
                            *slot = None;
                        }
                    }
                }
                output / *levels
            }
        };
        self.phase = (self.phase + delta).fract();
        let (right, left) = ((pan + 1.) * FRAC_PI_4).sin_cos();
        let wave = wave * gain * envelope;
        (wave * left, wave * right)
    }
}
