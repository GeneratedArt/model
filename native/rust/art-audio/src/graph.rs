//! Closed, versioned artist control protocol. All sources are synthesized by the existing engine.
use std::io::Write;
use std::str::FromStr;

use crate::{
    pan_from_azimuth,
    spectrum::{self, Spectral},
    wav::{self, RenderError, Report},
    Cue, Engine, Layout, Oscillator, Parameter, Refusal, Score, Tone, Voice, MAX_BLOCK,
};

pub const MAX_GRAPH_BYTES: usize = 65_536;
const HEADER: &str = "art-audio/graph-v1";

pub struct Graph {
    pub score: Score,
    pub spectral: Option<Spectral>,
}

fn number<T: FromStr>(token: &str) -> Result<T, String> {
    if token.len() > 24 {
        return Err("graph_number".into());
    }
    token.parse().map_err(|_| "graph_number".into())
}

fn tones(parts: &[&str]) -> Result<Vec<Tone>, String> {
    if parts.is_empty() || parts.len() > 8 {
        return Err("graph_partials".into());
    }
    parts
        .iter()
        .map(|part| {
            let (harmonic, weight) = part.split_once(':').ok_or("graph_partial")?;
            Ok(Tone {
                harmonic: number(harmonic)?,
                weight: number(weight)?,
            })
        })
        .collect()
}

fn voice(fields: &[&str]) -> Result<Voice, String> {
    let [id, start, end, attack, release, hz, phase, pan, gain, operator, arguments @ ..] = fields
    else {
        return Err("graph_voice_fields".into());
    };
    let oscillator = match (*operator, arguments) {
        ("additive", values) => Oscillator::Additive(tones(values)?),
        ("wavetable", values) => Oscillator::Wavetable(tones(values)?),
        ("noise", []) => Oscillator::Noise,
        ("resonator", [radius, modes @ ..]) => Oscillator::Resonator {
            radius: number(radius)?,
            modes: tones(modes)?,
        },
        ("grains", [duration_frames, rate_hz, source @ ..]) => Oscillator::Grains {
            duration_frames: number(duration_frames)?,
            rate_hz: number(rate_hz)?,
            source: tones(source)?,
        },
        ("am", [rate_hz, depth, carrier @ ..]) => Oscillator::AmplitudeMod {
            rate_hz: number(rate_hz)?,
            depth: number(depth)?,
            tones: tones(carrier)?,
        },
        ("fm", [rate_hz, deviation_hz, carrier @ ..]) => Oscillator::FrequencyMod {
            rate_hz: number(rate_hz)?,
            deviation_hz: number(deviation_hz)?,
            tones: tones(carrier)?,
        },
        _ => return Err("unsupported_graph_operator".into()),
    };
    Ok(Voice {
        id: number(id)?,
        start: number(start)?,
        end: number(end)?,
        attack: number(attack)?,
        release: number(release)?,
        frequency_hz: number(hz)?,
        phase_cycles: number(phase)?,
        pan: number(pan)?,
        gain: number(gain)?,
        oscillator,
    })
}

pub fn parse(input: &str, mute: bool) -> Result<Graph, String> {
    if input.len() > MAX_GRAPH_BYTES
        || !input.is_ascii()
        || input
            .bytes()
            .any(|b| b.is_ascii_control() && !matches!(b, b'\n' | b'\r' | b'\t'))
    {
        return Err("graph_byte_budget".into());
    }
    let mut lines = input
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'));
    if lines.next() != Some(HEADER) {
        return Err("graph_version".into());
    }
    let clock: Vec<_> = lines
        .next()
        .unwrap_or("")
        .split_ascii_whitespace()
        .collect();
    let ["clock", rate, frames, layout, seed] = clock.as_slice() else {
        return Err("graph_clock".into());
    };
    let mut score = Score {
        rate: number(rate)?,
        frames: number(frames)?,
        seed: number(seed)?,
        mute,
        layout: match *layout {
            "mono" => Layout::Mono,
            "stereo" => Layout::Stereo,
            _ => return Err("graph_layout".into()),
        },
        voices: Vec::new(),
        cues: Vec::new(),
    };
    let mut spectral = None;
    for line in lines {
        if line.len() > 512 {
            return Err("graph_line_budget".into());
        }
        let fields: Vec<_> = line.split_ascii_whitespace().collect();
        match fields.as_slice() {
            ["voice", args @ ..]
                if score.voices.len() < crate::MAX_VOICES && score.cues.is_empty() =>
            {
                score.voices.push(voice(args)?);
            }
            ["cue", sample, id, key, value, ramp] if score.cues.len() < 1024 => {
                let value: f64 = number(value)?;
                let (parameter, value) = match *key {
                    "frequency" => (Parameter::Frequency, value),
                    "gain" => (Parameter::Gain, value),
                    "pan" => (Parameter::Pan, value),
                    "azimuth" => (
                        Parameter::Pan,
                        pan_from_azimuth(value).map_err(|e| format!("{e:?}"))?,
                    ),
                    _ => return Err("unsupported_graph_control".into()),
                };
                score.cues.push(Cue {
                    sample: number(sample)?,
                    voice: number(id)?,
                    parameter,
                    value,
                    ramp: number(ramp)?,
                });
            }
            ["spectrum", window, low, high, skirt, outside, wet]
                if spectral.is_none() && score.voices.is_empty() =>
            {
                spectral = Some(Spectral {
                    window: number(window)?,
                    low_hz: number(low)?,
                    high_hz: number(high)?,
                    skirt_hz: number(skirt)?,
                    outside_gain: number(outside)?,
                    wet: number(wet)?,
                });
            }
            _ => return Err("unsupported_graph_record".into()),
        }
    }
    score.validate().map_err(|e| format!("{e:?}"))?;
    if let Some(shape) = spectral {
        shape
            .validate(score.rate, score.layout.channels(), score.frames as usize)
            .map_err(|e| format!("{e:?}"))?;
    }
    Ok(Graph { score, spectral })
}

pub struct GraphReport {
    pub frames: u64,
    pub meters: [crate::Meter; 2],
    pub source_limit_count: [u64; 2],
}

fn report(output: Report, source_limit_count: [u64; 2]) -> GraphReport {
    GraphReport {
        frames: output.frames,
        meters: output.meters,
        source_limit_count,
    }
}

pub fn render(
    mut writer: impl Write,
    graph: &Graph,
    block: usize,
) -> Result<GraphReport, RenderError> {
    let Some(shape) = graph.spectral else {
        return wav::render(writer, &graph.score, block, None).map(|output| {
            let limits = output.meters.map(|m| m.limit_count);
            report(output, limits)
        });
    };
    if !(1..=MAX_BLOCK).contains(&block) {
        return Err(Refusal::BufferBudget.into());
    }
    let mut engine = Engine::new(&graph.score)?;
    let channels = graph.score.layout.channels();
    let frames = graph.score.frames as usize;
    shape.validate(graph.score.rate, channels, frames)?;
    let mut raw = vec![0.; frames * channels];
    for output in raw.chunks_mut(block * channels) {
        engine.render(output)?;
    }
    let mut shaped = spectrum::apply(&raw, graph.score.rate, channels, shape)?;
    // Windowing can spread energy past the source's edge fade.
    let fade = (graph.score.rate / 200 - 1) as f32;
    for (frame, values) in shaped.chunks_exact_mut(channels).enumerate() {
        let level = ((frame.min(frames - 1 - frame) as f32) / fade).min(1.);
        for value in values {
            *value *= level;
        }
    }
    wav::filtered(&mut writer, graph.score.rate, channels, &shaped)
        .map(|output| report(output, engine.meters.map(|m| m.limit_count)))
}
