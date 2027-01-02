use generatedart_art_audio::{
    pan_from_azimuth, sample_at_frame,
    study::{ratio_study, Ratio},
    wav, Cue, Engine, Layout, Oscillator, Parameter, Refusal, Score, Tone, Voice, MAX_VOICES,
};

fn tone(harmonic: u8, weight: f64) -> Tone {
    Tone { harmonic, weight }
}

fn single(rate: u32) -> Score {
    Score {
        rate,
        frames: u64::from(rate),
        layout: Layout::Stereo,
        seed: 208,
        mute: false,
        voices: vec![Voice {
            id: 1,
            start: 0,
            end: u64::from(rate),
            attack: 128,
            release: 128,
            frequency_hz: 440.,
            phase_cycles: 0.,
            pan: -1.,
            gain: 0.25,
            oscillator: Oscillator::Additive(vec![tone(1, 1.)]),
        }],
        cues: vec![],
    }
}

fn audio(score: &Score, block: usize) -> Vec<f32> {
    let mut engine = Engine::new(score).unwrap();
    let mut out = Vec::new();
    let channels = score.layout.channels();
    let mut samples = vec![0.; block * channels];
    while engine.frames_remaining() != 0 {
        let n = engine.render(&mut samples).unwrap();
        out.extend_from_slice(&samples[..n * channels]);
    }
    out
}

fn fixture(rate: u32, mute: bool) -> Score {
    ratio_study(
        rate,
        Ratio {
            x: 2,
            y: 3,
            target_y: 4,
            phase_per_mille: 115,
            damping_per_mille: 985,
        },
        mute,
    )
    .unwrap()
}

fn peak_at(samples: &[f32], rate: u32, f: f64) -> f64 {
    // Direct complex coefficient, independent of generator phase/oscillator state.
    let (a, b) = samples
        .iter()
        .enumerate()
        .fold((0., 0.), |(a, b), (i, sample)| {
            let phase = std::f64::consts::TAU * f * i as f64 / f64::from(rate);
            (
                a + f64::from(*sample) * phase.cos(),
                b + f64::from(*sample) * phase.sin(),
            )
        });
    2. * a.hypot(b) / samples.len() as f64
}

#[test]
fn rates_orientation_dc_loop_seam_and_spectrum() {
    for rate in [44_100, 48_000] {
        let mut score = single(rate);
        let stereo = audio(&score, 377);
        assert_eq!(stereo.len(), rate as usize * 2);
        let left: Vec<_> = stereo.iter().step_by(2).copied().collect();
        assert!(stereo.iter().skip(1).step_by(2).all(|s| *s == 0.));
        assert!(left.iter().all(|s| s.is_finite() && s.abs() <= 0.27));
        assert_eq!((*left.first().unwrap(), *left.last().unwrap()), (0., 0.));
        assert!(left[1].abs() < 0.0001 && left[left.len() - 2].abs() < 0.005);
        assert!(left.iter().map(|x| f64::from(*x)).sum::<f64>().abs() / f64::from(rate) < 0.0001);
        assert!(peak_at(&left, rate, 440.) > 0.24);
        assert!(peak_at(&left, rate, 451.) < 0.01);
        score.voices[0].pan = pan_from_azimuth(90.).unwrap();
        let right = audio(&score, 256);
        assert!(right.iter().step_by(2).all(|s| s.abs() < 1e-6));
        assert!(right.iter().skip(1).step_by(2).any(|s| s.abs() > 0.2));
        score.layout = Layout::Mono;
        assert_eq!(audio(&score, 13).len(), rate as usize);
    }
}

#[test]
fn original_bank_renders_identical_byte_streams_after_seek_and_across_blocks() {
    let score = fixture(48_000, false);
    let mut a = Vec::new();
    let mut b = Vec::new();
    let report = wav::render(&mut a, &score, 101, None).unwrap();
    wav::render(&mut b, &score, 4096, None).unwrap();
    assert_eq!(a, b);
    assert_eq!(report.frames, 192_000);
    assert!(report
        .meters
        .iter()
        .all(|m| m.peak > 0.1 && m.peak < 0.8 && m.limit_count == 0));
    let samples = audio(&score, 747);
    let mut engine = Engine::new(&score).unwrap();
    for at in [0, 96_001, 110_008, 191_990] {
        engine.seek(at).unwrap();
        let mut samples_after = [0.; 20];
        assert_eq!(engine.render(&mut samples_after), Ok(10));
        assert_eq!(
            samples_after,
            samples[at as usize * 2..at as usize * 2 + 20]
        );
    }
    // A long independent preview clock, including dropped frames, leaves PCM untouched.
    assert_eq!(
        sample_at_frame(107_892, 48_000, 30_000, 1001),
        Ok(172_799_827)
    );
    let mute = fixture(44_100, true);
    let mut muted = Vec::new();
    let info = wav::render(&mut muted, &mute, 512, None).unwrap();
    assert_eq!(info.frames, 176_400);
    assert!(muted[44..].iter().all(|byte| *byte == 0));
}

#[test]
fn independent_waveforms_are_finite_and_seeded() {
    let mut score = single(48_000);
    for oscillator in [
        Oscillator::Wavetable(vec![tone(1, 0.8), tone(3, 0.2)]),
        Oscillator::Noise,
        Oscillator::Resonator {
            modes: vec![tone(1, 0.8), tone(3, 0.2)],
            radius: 0.999,
        },
        Oscillator::Grains {
            duration_frames: 1800,
            rate_hz: 32.,
            source: vec![tone(1, 0.8), tone(3, 0.2)],
        },
    ] {
        score.voices[0].oscillator = oscillator;
        let a = audio(&score, 256);
        assert_eq!(a, audio(&score, 317));
        assert!(a.iter().all(|v| v.is_finite()));
        assert!(a.iter().any(|sample| sample.abs() > 0.001));
    }
    score.voices[0].oscillator = Oscillator::Noise;
    let a = audio(&score, 256);
    score.seed += 1;
    assert_ne!(a, audio(&score, 256));
}

#[test]
fn refusal_and_peak_protection() {
    let mut score = single(48_000);
    score.rate = 22_050;
    assert_eq!(score.validate(), Err(Refusal::SampleRate));
    score = single(48_000);
    score.voices[0].frequency_hz = f64::NAN;
    assert_eq!(score.validate(), Err(Refusal::Nyquist));
    score = single(44_100);
    score.voices[0].oscillator = Oscillator::Wavetable(vec![tone(4, 1.)]);
    score.voices[0].frequency_hz = 5200.;
    assert_eq!(score.validate(), Err(Refusal::Nyquist));
    score = single(48_000);
    score.voices[0].oscillator = Oscillator::Resonator {
        modes: vec![tone(1, 1.)],
        radius: 1.,
    };
    assert_eq!(score.validate(), Err(Refusal::UnstableResonance));
    score.voices[0].oscillator = Oscillator::Grains {
        duration_frames: 12_000,
        rate_hz: 160.,
        source: vec![tone(1, 1.)],
    };
    assert_eq!(score.validate(), Err(Refusal::GrainBudget));
    score = single(48_000);
    score.voices = vec![score.voices[0].clone(); MAX_VOICES + 1];
    assert_eq!(score.validate(), Err(Refusal::VoiceBudget));
    score = single(48_000);
    score.cues = vec![
        Cue {
            sample: 50,
            voice: 1,
            parameter: Parameter::Pan,
            value: 0.2,
            ramp: 100
        };
        2
    ];
    assert_eq!(score.validate(), Err(Refusal::EventOrder));
    score.cues.clear();
    let voice = score.voices[0].clone();
    score.voices = (1..=6)
        .map(|id| Voice {
            id,
            gain: 0.5,
            ..voice.clone()
        })
        .collect();
    let mut protected = Vec::new();
    let report = wav::render(&mut protected, &score, 512, None).unwrap();
    assert!(report.meters[0].limit_count > 100 && report.meters[0].peak == 0.96);
}

#[test]
fn bounded_cancellation_is_faded_and_header_matches_decoded_length() {
    let score = single(48_000);
    let mut all = Vec::new();
    let mut short = Vec::new();
    wav::render(&mut all, &score, 127, None).unwrap();
    let partial = wav::render(&mut short, &score, 127, Some(12_003)).unwrap();
    assert_eq!(partial.frames, 12_243);
    assert_eq!(
        u32::from_le_bytes(short[40..44].try_into().unwrap()) as usize,
        short.len() - 44
    );
    assert_eq!(&short[44..44 + 12_003 * 4], &all[44..44 + 12_003 * 4]);
    assert_eq!(&short[short.len() - 4..], &[0; 4]);
    assert_ne!(
        &short[short.len() - 48..short.len() - 4],
        &all[short.len() - 48..short.len() - 4]
    );
}

#[test]
fn arrival_is_ceiled_once_on_the_canonical_audio_clock() {
    use generatedart_art_audio::{sample_at_observation, Refusal};
    assert_eq!(sample_at_observation(1, 48_000, 1, 1), Ok(1));
    assert_eq!(sample_at_observation(125, 48_000, 1, 1), Ok(6));
    assert_eq!(sample_at_observation(125, 48_000, 1, 7), Ok(1));
    assert_eq!(sample_at_observation(126, 48_000, 1, 1), Ok(7));
    assert_eq!(
        sample_at_observation(3_600_000_000, 48_000, 1, 1),
        Ok(172_800_000)
    );
    assert_eq!(
        sample_at_observation(125, 48_000, 1, 0),
        Err(Refusal::InvalidClock)
    );
    assert_eq!(
        sample_at_observation(u64::MAX, u32::MAX, u32::MAX, 1),
        Err(Refusal::InvalidClock)
    );
}

#[test]
fn clock_command_reports_exact_fractional_boundaries() {
    let binary = env!("CARGO_BIN_EXE_generatedart-art-audio");
    let result = std::process::Command::new(binary)
        .args(["--clock", "48000", "30000", "1001", "5"])
        .output()
        .unwrap();
    assert!(result.status.success());
    assert_eq!(
        String::from_utf8(result.stdout).unwrap().trim(),
        r#"{"version":1,"sampleRate":48000,"fps":[30000,1001],"boundaries":[0, 1601, 3203, 4804, 6406, 8008]}"#
    );
}
