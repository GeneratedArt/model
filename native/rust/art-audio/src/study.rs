use crate::{Cue, Layout, Oscillator, Parameter, Refusal, Score, Tone, Voice};

pub const VERSION: u32 = 1;
pub const BASE_HZ: f64 = 132.;

#[derive(Clone, Copy, Debug)]
pub struct Ratio {
    pub x: u8,
    pub y: u8,
    pub target_y: u8,
    pub phase_per_mille: i16,
    pub damping_per_mille: u16,
}

impl Ratio {
    pub fn validate(self) -> Result<(), Refusal> {
        if !(1..=12).contains(&self.x)
            || !(1..=12).contains(&self.y)
            || !(1..=12).contains(&self.target_y)
            || !(-1000..=1000).contains(&self.phase_per_mille)
            || self.damping_per_mille > 999
        {
            return Err(Refusal::ControlRange);
        }
        Ok(())
    }
}

pub fn ratio_study(rate: u32, ratio: Ratio, mute: bool) -> Result<Score, Refusal> {
    ratio.validate()?;
    if !matches!(rate, 44_100 | 48_000) {
        return Err(Refusal::SampleRate);
    }
    let end = u64::from(rate) * 4;
    let voice = |id, frequency_hz, pan, gain, phase_cycles, oscillator| Voice {
        id,
        start: 0,
        end,
        attack: rate / 12,
        release: rate / 7,
        frequency_hz,
        phase_cycles,
        pan,
        gain,
        oscillator,
    };
    let p = f64::from(ratio.phase_per_mille) / 1000.;
    let by = BASE_HZ * f64::from(ratio.y);
    let at = u64::from(rate) * 2;
    let sweep = rate / 4;
    let voices = vec![
        voice(
            1,
            BASE_HZ * f64::from(ratio.x),
            -0.65,
            0.22,
            0.,
            Oscillator::Additive(vec![
                Tone {
                    harmonic: 1,
                    weight: 0.82,
                },
                Tone {
                    harmonic: 2,
                    weight: 0.14,
                },
            ]),
        ),
        voice(
            2,
            by,
            0.62,
            0.23,
            p,
            Oscillator::Wavetable(vec![
                Tone {
                    harmonic: 1,
                    weight: 0.76,
                },
                Tone {
                    harmonic: 3,
                    weight: 0.16,
                },
            ]),
        ),
        voice(
            3,
            by / 2.,
            -0.08,
            0.18,
            0.,
            Oscillator::Resonator {
                modes: vec![
                    Tone {
                        harmonic: 1,
                        weight: 0.7,
                    },
                    Tone {
                        harmonic: 3,
                        weight: 0.24,
                    },
                ],
                radius: f64::from(ratio.damping_per_mille) / 1000.,
            },
        ),
        voice(
            4,
            by / 2.,
            0.25,
            0.07,
            p,
            Oscillator::Grains {
                duration_frames: rate / 18,
                rate_hz: 32.,
                source: vec![
                    Tone {
                        harmonic: 1,
                        weight: 0.6,
                    },
                    Tone {
                        harmonic: 2,
                        weight: 0.2,
                    },
                ],
            },
        ),
        voice(5, BASE_HZ, 0., 0.01, 0., Oscillator::Noise),
    ];
    let target = BASE_HZ * f64::from(ratio.target_y);
    let cues = vec![
        Cue {
            sample: at,
            voice: 2,
            parameter: Parameter::Frequency,
            value: target,
            ramp: sweep,
        },
        Cue {
            sample: at,
            voice: 2,
            parameter: Parameter::Pan,
            value: 0.22,
            ramp: sweep,
        },
        Cue {
            sample: at,
            voice: 3,
            parameter: Parameter::Frequency,
            value: target / 2.,
            ramp: sweep,
        },
        Cue {
            sample: at,
            voice: 4,
            parameter: Parameter::Frequency,
            value: target / 2.,
            ramp: sweep,
        },
    ];
    let score = Score {
        rate,
        frames: end,
        layout: Layout::Stereo,
        seed: 0x2026_220,
        mute,
        voices,
        cues,
    };
    score.validate()?;
    Ok(score)
}
