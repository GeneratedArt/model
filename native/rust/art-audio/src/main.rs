use generatedart_art_audio::{
    study::{ratio_study, Ratio, BASE_HZ, VERSION},
    wav,
};
use std::fs::OpenOptions;
use std::io::BufWriter;
use std::path::PathBuf;
use std::str::FromStr;

fn parse<T: FromStr>(text: &str) -> Result<T, String> {
    if text.len() > 12 {
        return Err("invalid_argument".into());
    }
    text.parse().map_err(|_| "invalid_argument".into())
}

fn run() -> Result<(), String> {
    let args: Vec<_> = std::env::args_os().skip(1).take(10).collect();
    let [path, rate, block, x, y, target, phase, damping, audibility] = args.as_slice() else {
        return Err("usage: art-audio WAV RATE BLOCK X Y TARGET_Y PHASE_PER_MILLE DAMPING_PER_MILLE mute|synthesize".into());
    };
    let utf8 = |s: &std::ffi::OsStr| s.to_str().map(str::to_owned).ok_or("invalid_argument");
    let rate = parse(&utf8(rate)?)?;
    let block = parse(&utf8(block)?)?;
    if !(1..=generatedart_art_audio::MAX_BLOCK).contains(&block) {
        return Err("invalid_block".into());
    }
    let ratio = Ratio {
        x: parse(&utf8(x)?)?,
        y: parse(&utf8(y)?)?,
        target_y: parse(&utf8(target)?)?,
        phase_per_mille: parse(&utf8(phase)?)?,
        damping_per_mille: parse(&utf8(damping)?)?,
    };
    let mute = match utf8(audibility)?.as_str() {
        "mute" => true,
        "synthesize" => false,
        _ => return Err("invalid_audibility".into()),
    };
    let score = ratio_study(rate, ratio, mute).map_err(|r| format!("{r:?}"))?;
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(PathBuf::from(path))
        .map_err(|_| "wave_output_refused")?;
    let mut output = BufWriter::new(file);
    let report = wav::render(&mut output, &score, block, None).map_err(|e| e.code())?;
    use std::io::Write;
    output.flush().map_err(|_| "wave_output_refused")?;
    let [l, r] = report.meters;
    println!(concat!("{{\"version\":{},\"evidenceClass\":\"synthetic\",\"sampleRate\":{},",
        "\"frames\":{},\"channels\":[\"left\",\"right\"],\"sampleFormat\":\"pcm-s16le\",\"mute\":{},",
        "\"ratio\":[{},{}],\"targetY\":{},\"phasePerMille\":{},\"dampingPerMille\":{},\"baseHz\":{},",
        "\"cue\":{{\"sample\":{},\"ramp\":{}}},\"peak\":[{},{}],\"preLimitCount\":[{},{}],\"dcMean\":[{},{}]}}"),
        VERSION, rate, report.frames, mute, ratio.x, ratio.y, ratio.target_y, ratio.phase_per_mille,
        ratio.damping_per_mille, BASE_HZ, score.cues[0].sample, score.cues[0].ramp,
        l.peak,r.peak,l.limit_count,r.limit_count,l.sample_sum/l.samples as f64,r.sample_sum/r.samples as f64);
    Ok(())
}

fn main() -> std::process::ExitCode {
    match run() {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(reason) => {
            eprintln!("{reason}");
            std::process::ExitCode::from(2)
        }
    }
}
