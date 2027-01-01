//! Windowed spectral band shaping confined to already synthesized local samples.
use crate::{within, Refusal};
use std::f64::consts::TAU;

#[derive(Clone, Copy, Debug)]
pub struct Spectral {
    pub window: usize,
    pub low_hz: f64,
    pub high_hz: f64,
    pub skirt_hz: f64,
    pub outside_gain: f64,
    pub wet: f64,
}

impl Spectral {
    pub fn validate(self, rate: u32, channels: usize, frames: usize) -> Result<(), Refusal> {
        if !matches!(rate, 44_100 | 48_000)
            || !matches!(channels, 1 | 2)
            || !(1..=12 * rate as usize).contains(&frames)
            || !matches!(self.window, 256 | 512 | 1024 | 2048)
            || !within(
                self.skirt_hz,
                f64::from(rate) / self.window as f64,
                f64::from(rate) / 8.,
            )
            || !within(self.low_hz, self.skirt_hz, self.high_hz - self.skirt_hz)
            || !within(self.high_hz + self.skirt_hz, 0., f64::from(rate) * 0.48)
            || !within(self.outside_gain, 0., 1.)
            || !within(self.wet, 0., 1.)
        {
            return Err(Refusal::SpectrumBudget);
        }
        Ok(())
    }

    fn gain(self, frequency: f64) -> f64 {
        let below = (frequency - self.low_hz + self.skirt_hz) / self.skirt_hz;
        let above = (self.high_hz + self.skirt_hz - frequency) / self.skirt_hz;
        let t = below.min(above).clamp(0., 1.);
        self.outside_gain + (1. - self.outside_gain) * t * t * (3. - 2. * t)
    }
}

#[derive(Clone, Copy, Default)]
struct Complex {
    re: f64,
    im: f64,
}

fn transform(data: &mut [Complex], inverse: bool) {
    let n = data.len();
    let mut reversed = 0;
    for i in 1..n {
        let mut bit = n >> 1;
        while reversed & bit != 0 {
            reversed ^= bit;
            bit >>= 1;
        }
        reversed ^= bit;
        if i < reversed {
            data.swap(i, reversed);
        }
    }
    let sign = if inverse { 1. } else { -1. };
    let mut group = 2;
    while group <= n {
        for half in 0..group / 2 {
            let (sin, cos) = (sign * TAU * half as f64 / group as f64).sin_cos();
            for left in (half..n).step_by(group) {
                let right = left + group / 2;
                let b = data[right];
                let a = data[left];
                let re = b.re * cos - b.im * sin;
                let im = b.re * sin + b.im * cos;
                data[left] = Complex {
                    re: a.re + re,
                    im: a.im + im,
                };
                data[right] = Complex {
                    re: a.re - re,
                    im: a.im - im,
                };
            }
        }
        group *= 2;
    }
    if inverse {
        for x in data {
            x.re /= n as f64;
            x.im /= n as f64;
        }
    }
}

/// Hann analysis/synthesis, half-window hop and explicit overlap normalization.
/// Caller owns the existing limiter and PCM endpoint fade.
pub fn apply(
    samples: &[f32],
    rate: u32,
    channels: usize,
    shape: Spectral,
) -> Result<Vec<f32>, Refusal> {
    if !matches!(channels, 1 | 2) || samples.len() % channels != 0 {
        return Err(Refusal::SpectrumBudget);
    }
    let frames = samples.len() / channels;
    shape.validate(rate, channels, frames)?;
    if samples.iter().any(|v| !v.is_finite() || v.abs() > 1.) {
        return Err(Refusal::NonFinite);
    }
    let n = shape.window;
    let hop = n / 2;
    let window: Vec<_> = (0..n)
        .map(|i| 0.5 - 0.5 * (TAU * i as f64 / n as f64).cos())
        .collect();
    let gains: Vec<_> = (0..n)
        .map(|i| shape.gain(i.min(n - i) as f64 * f64::from(rate) / n as f64))
        .collect();
    let mut sums = vec![0.; samples.len()];
    let mut weights = vec![0.; frames];
    let mut data = vec![Complex::default(); n];
    for start in (0..frames + hop).step_by(hop) {
        for channel in 0..channels {
            for (i, point) in data.iter_mut().enumerate() {
                let source = (start + i).checked_sub(hop).filter(|&p| p < frames);
                let re =
                    source.map_or(0., |p| f64::from(samples[p * channels + channel])) * window[i];
                *point = Complex { re, im: 0. };
            }
            transform(&mut data, false);
            for (x, gain) in data.iter_mut().zip(&gains) {
                x.re *= gain;
                x.im *= gain;
            }
            transform(&mut data, true);
            for (i, sample) in data.iter().enumerate() {
                if let Some(frame) = (start + i).checked_sub(hop).filter(|&p| p < frames) {
                    sums[frame * channels + channel] += sample.re * window[i];
                    if channel == 0 {
                        weights[frame] += window[i] * window[i];
                    }
                }
            }
        }
    }
    Ok(sums
        .into_iter()
        .zip(samples)
        .enumerate()
        .map(|(i, (wet, dry))| {
            (f64::from(*dry) * (1. - shape.wet) + (wet / weights[i / channels]) * shape.wet) as f32
        })
        .collect())
}
