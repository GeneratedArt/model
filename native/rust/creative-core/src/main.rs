use generatedart_creative_core::{
    canonical_words, first_eight,
    raster::{self, Extent},
    seed_words,
};
use std::fmt::Write;

fn fixture() -> Result<String, &'static str> {
    let args: Vec<_> = std::env::args().skip(1).take(6).collect();
    if let [version, kind, width, height, seed] = &args[..] {
        if version != "raster-v1" {
            return Err("unsupported_fixture_version");
        }
        let dimension = |value: &str| {
            if value.is_empty() || value.len() > 3 || !value.bytes().all(|c| c.is_ascii_digit()) {
                return Err("invalid_extent");
            }
            value.parse().map_err(|_| "invalid_extent")
        };
        if seed.is_empty() || seed.len() > 10 || !seed.bytes().all(|c| c.is_ascii_digit()) {
            return Err("invalid_seed");
        }
        let size = Extent {
            width: dimension(width)?,
            height: dimension(height)?,
        };
        let passes = raster::fixture(kind, size, seed.parse().map_err(|_| "invalid_seed")?)?;
        let mut out = String::from("{\"passes\":[");
        for (index, (id, values)) in passes.iter().enumerate() {
            if index > 0 {
                out.push(',');
            }
            write!(out, "{{\"id\":\"{id}\",\"values\":[").map_err(|_| "output_failed")?;
            for (i, value) in values.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                write!(out, "{value}").map_err(|_| "output_failed")?;
            }
            out.push_str("]}");
        }
        out.push_str("],\"version\":1}");
        return Ok(out);
    }
    let [version, hash, count] = &args[..] else {
        return Err("invalid_fixture_request");
    };
    if version != "words-v1" {
        return Err("unsupported_fixture_version");
    }
    if count.is_empty() || count.len() > 5 || !count.bytes().all(|c| c.is_ascii_digit()) {
        return Err("invalid_count");
    }
    let seed = first_eight(hash).map_err(|error| error.code())?;
    let size = count.parse().map_err(|_| "invalid_count")?;
    let words = seed_words(seed, size).map_err(|error| error.code())?;
    canonical_words(&words).map_err(|error| error.code())
}

fn main() -> std::process::ExitCode {
    match fixture() {
        Ok(out) => {
            println!("{out}");
            std::process::ExitCode::SUCCESS
        }
        Err(code) => {
            eprintln!("{code}");
            std::process::ExitCode::from(2)
        }
    }
}
