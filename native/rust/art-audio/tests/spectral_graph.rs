use generatedart_art_audio::{
    graph,
    spectrum::{self, Spectral},
    Engine, Layout, Oscillator, Refusal, Score, Tone, Voice,
};
use std::f64::consts::TAU;

fn shape() -> Spectral {
    Spectral {
        window: 1024,
        low_hz: 150.,
        high_hz: 900.,
        skirt_hz: 200.,
        outside_gain: 0.,
        wet: 1.,
    }
}

fn projection(samples: &[f32], frequency: f64, rate: u32) -> f64 {
    let (a, b) = samples
        .iter()
        .enumerate()
        .fold((0., 0.), |(re, im), (i, &v)| {
            let (sin, cos) = (TAU * frequency * i as f64 / f64::from(rate)).sin_cos();
            (re + f64::from(v) * cos, im + f64::from(v) * sin)
        });
    2. * a.hypot(b) / samples.len() as f64
}

#[test]
fn unity_reconstructs_both_edges_and_a_band_rejects_an_independent_tone() {
    for rate in [44_100, 48_000] {
        let input: Vec<f32> = (0..rate)
            .map(|i| {
                let t = f64::from(i) / f64::from(rate);
                (0.25 * (TAU * 410. * t).cos() + 0.13 * (TAU * 2500. * t).cos()) as f32
            })
            .collect();
        let correct = Spectral {
            low_hz: 300.,
            outside_gain: 1.,
            ..shape()
        };
        let reconstructed = spectrum::apply(&input, rate, 1, correct).unwrap();
        assert!(input
            .iter()
            .zip(reconstructed)
            .all(|(&x, y)| (x - y).abs() <= 2e-7));
        let filtered = spectrum::apply(
            &input,
            rate,
            1,
            Spectral {
                outside_gain: 0.,
                ..correct
            },
        )
        .unwrap();
        assert!((projection(&filtered, 410., rate) - 0.25).abs() < 0.003);
        assert!(projection(&filtered, 2500., rate) < 0.001);
        assert!(matches!(
            spectrum::apply(&[f32::NAN], rate, 1, correct),
            Err(Refusal::NonFinite)
        ));
        assert!(matches!(
            spectrum::apply(
                &input,
                rate,
                1,
                Spectral {
                    window: 333,
                    ..correct
                }
            ),
            Err(Refusal::SpectrumBudget)
        ));
    }
}

fn model(oscillator: Oscillator) -> Score {
    Score {
        rate: 48_000,
        frames: 48_000,
        layout: Layout::Mono,
        seed: 36,
        mute: false,
        voices: vec![Voice {
            id: 1,
            start: 0,
            end: 48_000,
            attack: 256,
            release: 256,
            frequency_hz: 800.,
            phase_cycles: 0.,
            pan: 0.,
            gain: 0.30,
            oscillator,
        }],
        cues: vec![],
    }
}

fn render(score: &Score) -> Vec<f32> {
    let mut engine = Engine::new(score).unwrap();
    let mut values = vec![0.; score.frames as usize];
    for part in values.chunks_mut(431) {
        engine.render(part).unwrap();
    }
    values
}

#[test]
fn modulation_sidebands_and_nyquist_guard_are_observable() {
    let tones = vec![Tone {
        harmonic: 1,
        weight: 1.,
    }];
    let am = model(Oscillator::AmplitudeMod {
        tones: tones.clone(),
        rate_hz: 40.,
        depth: 0.8,
    });
    let wave = render(&am);
    let wave = &wave[4800..43_200];
    let carrier = projection(wave, 800., am.rate);
    for side in [760., 840.] {
        assert!((projection(wave, side, am.rate) / carrier - 1. / 3.).abs() < 0.002);
    }
    assert!(projection(wave, 880., am.rate) < 1e-5);
    let fm = model(Oscillator::FrequencyMod {
        tones: tones.clone(),
        rate_hz: 50.,
        deviation_hz: 50.,
    });
    let wave = render(&fm);
    let wave = &wave[4800..43_200];
    // Independent Bessel coefficients at index one: J1(1) / J0(1).
    for side in [750., 850.] {
        assert!(
            (projection(wave, side, fm.rate) / projection(wave, 800., fm.rate) - 0.57508).abs()
                < 0.002
        );
    }
    let dry = model(Oscillator::Additive(tones.clone()));
    let zero = model(Oscillator::FrequencyMod {
        tones,
        rate_hz: 50.,
        deviation_hz: 0.,
    });
    assert_eq!(render(&dry), render(&zero));
    let mut invalid = fm;
    invalid.voices[0].frequency_hz = 21_500.;
    assert_eq!(invalid.validate(), Err(Refusal::Nyquist));
}

const GRAPH: &str = "art-audio/graph-v1\nclock 48000 9600 stereo 1254\nspectrum 512 200 1700 100 0.25 0.65\nvoice 1 0 9600 240 240 240 0 -0.5 0.21 am 32 0.4 1:0.8\nvoice 2 0 9600 240 240 440 0 0.6 0.19 fm 28 16 1:0.8\ncue 4800 1 azimuth 52 800\n";

#[test]
fn graph_is_deterministic_with_audibility_and_profile_failures_explicit() {
    let g = graph::parse(GRAPH, false).unwrap();
    let mut a = Vec::new();
    let mut b = Vec::new();
    let stats = graph::render(&mut a, &g, 127).unwrap();
    graph::render(&mut b, &g, 4093).unwrap();
    assert_eq!(a, b);
    assert_eq!(stats.frames, 9600);
    assert!(stats
        .meters
        .iter()
        .all(|m| m.peak > 0.05 && m.limit_count == 0));
    let g = graph::parse(GRAPH, true).unwrap();
    let mut silent = Vec::new();
    graph::render(&mut silent, &g, 170).unwrap();
    assert!(silent[44..].iter().all(|&b| b == 0));
    assert!(graph::parse(&GRAPH.replace("voice 1", "external 1"), true).is_err());
    assert!(graph::parse(&GRAPH.replace("spectrum 512", "spectrum 16384"), true).is_err());
    assert!(graph::parse(&GRAPH.replace("cue 4800", "cue 18000"), true).is_err());
}

#[test]
fn the_spectral_stage_cannot_hide_source_limiting() {
    let mut score = model(Oscillator::Additive(vec![Tone {
        harmonic: 1,
        weight: 1.,
    }]));
    let mut voice = score.voices[0].clone();
    voice.frequency_hz = 2500.;
    voice.gain = 0.5;
    score.voices = (1..=12)
        .map(|id| Voice {
            id,
            ..voice.clone()
        })
        .collect();
    let shape = Spectral {
        low_hz: 300.,
        ..shape()
    };
    let graph = graph::Graph {
        score,
        spectral: Some(shape),
    };
    let observed = graph::render(Vec::new(), &graph, 509).unwrap();
    assert!(observed.source_limit_count[0] > 1000);
    assert_eq!(observed.meters[0].limit_count, 0);
    assert!(observed.meters[0].peak < 0.05);
}
