use generatedart_creative_core::{canonical_words, first_eight, seed_words};

fn fixture() -> Result<String, &'static str> {
    let args: Vec<_> = std::env::args().skip(1).take(4).collect();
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
