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

fn graph(args: &[std::ffi::OsString]) -> Result<(), String> {
    use generatedart_art_audio::graph::{parse as parse_graph, render, MAX_GRAPH_BYTES};
    use std::fs::File;
    use std::io::{Read, Write};
    let [_, graph, path, block, audibility] = args else {
        return Err("usage: art-audio --graph GRAPH WAV BLOCK mute|synthesize".into());
    };
    let mute = match audibility.to_str() {
        Some("mute") => true,
        Some("synthesize") => false,
        _ => return Err("invalid_audibility".into()),
    };
    let block = parse::<usize>(block.to_str().ok_or("invalid_argument")?)?;
    if !(1..=generatedart_art_audio::MAX_BLOCK).contains(&block) {
        return Err("invalid_block".into());
    }
    if !std::fs::metadata(graph)
        .map_err(|_| "graph_input_refused")?
        .is_file()
    {
        return Err("graph_input_refused".into());
    }
    let file = File::open(graph).map_err(|_| "graph_input_refused")?;
    if !file
        .metadata()
        .map_err(|_| "graph_input_refused")?
        .is_file()
    {
        return Err("graph_input_refused".into());
    }
    let mut input = String::new();
    file.take(MAX_GRAPH_BYTES as u64 + 1)
        .read_to_string(&mut input)
        .map_err(|_| "graph_input_refused")?;
    let graph = parse_graph(&input, mute)?;
    let file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map_err(|_| "wave_output_refused")?;
    let mut output = BufWriter::new(file);
    let measured = render(&mut output, &graph, block).map_err(|e| e.code())?;
    output.flush().map_err(|_| "wave_output_refused")?;
    let channels = graph.score.layout.channels();
    println!(
        concat!(
            "{{\"version\":1,\"evidenceClass\":\"synthetic\",\"sampleRate\":{},\"frames\":{},",
            "\"channels\":{},\"block\":{},\"mute\":{},\"spectral\":{},\"voices\":{},\"cues\":{},",
            "\"peak\":{:?},\"preLimitCount\":{:?},\"sourceLimitCount\":{:?}}}"
        ),
        graph.score.rate,
        measured.frames,
        channels,
        block,
        mute,
        graph.spectral.is_some(),
        graph.score.voices.len(),
        graph.score.cues.len(),
        measured.meters[..channels]
            .iter()
            .map(|m| m.peak)
            .collect::<Vec<_>>(),
        measured.meters[..channels]
            .iter()
            .map(|m| m.limit_count)
            .collect::<Vec<_>>(),
        &measured.source_limit_count[..channels]
    );
    Ok(())
}

fn clock(args: &[std::ffi::OsString]) -> Result<(), String> {
    use generatedart_art_audio::sample_at_frame;

    let [_, rate, numerator, denominator, count] = args else {
        return Err("usage: art-audio --clock RATE NUMERATOR DENOMINATOR COUNT".into());
    };
    let uint = |token: &std::ffi::OsString| parse::<u32>(token.to_str().ok_or("invalid_argument")?);
    let (rate, numerator, denominator, count) = (
        uint(rate)?,
        uint(numerator)?,
        uint(denominator)?,
        uint(count)?,
    );
    if !matches!(rate, 44_100 | 48_000)
        || numerator == 0
        || denominator == 0
        || !(1..=600).contains(&count)
    {
        return Err("invalid_clock_query".into());
    }
    let end = sample_at_frame(u64::from(count), rate, numerator, denominator)
        .map_err(|_| "invalid_clock_query")?;
    if end > u64::from(rate) * 20 || end < u64::from(count) {
        return Err("invalid_clock_query".into());
    }
    let starts = (0..=u64::from(count))
        .map(|frame| sample_at_frame(frame, rate, numerator, denominator))
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| "invalid_clock_query")?;
    println!(
        "{{\"version\":1,\"sampleRate\":{rate},\"fps\":[{numerator},{denominator}],\"boundaries\":{starts:?}}}"
    );
    Ok(())
}

fn run() -> Result<(), String> {
    let args: Vec<_> = std::env::args_os().skip(1).take(10).collect();
    if args.first().is_some_and(|arg| arg == "--clock") {
        return clock(&args);
    }
    if args.first().is_some_and(|arg| arg == "--graph") {
        return graph(&args);
    }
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
