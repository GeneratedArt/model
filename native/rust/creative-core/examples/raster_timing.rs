use generatedart_creative_core::raster::{fixture, Extent};
use std::{hint::black_box, time::Instant};

fn main() -> Result<(), &'static str> {
    let mut cases = Vec::new();
    for (width, height) in [(32, 24), (64, 48), (128, 96)] {
        for (name, passes) in [("blur-x", 1), ("blur", 2)] {
            let size = Extent { width, height };
            let cold = Instant::now();
            let golden = fixture(name, size, 17)?;
            let cold_ns = cold.elapsed().as_nanos();
            let mut timings = Vec::new();
            for _ in 0..20 {
                let start = Instant::now();
                let output = black_box(fixture(name, size, 17)?);
                timings.push(start.elapsed().as_nanos());
                if output != golden {
                    return Err("rust_raster_drift");
                }
            }
            timings.sort_unstable();
            let median = (timings[9] + timings[10]) / 2;
            cases.push(format!(
                "{{\"width\":{width},\"height\":{height},\"passes\":{passes},\"coldNs\":{cold_ns},\"medianNs\":{median},\"p95Ns\":{},\"samples\":20}}",
                timings[18],
            ));
        }
    }
    let rss = std::fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|status| {
            status
                .lines()
                .find(|line| line.starts_with("VmHWM:"))
                .and_then(|line| line.split_whitespace().nth(1))
                .and_then(|value| value.parse::<u64>().ok())
        })
        .map_or_else(|| "null".to_owned(), |value| value.to_string());
    println!("{{\"evidenceClass\":\"synthetic\",\"lane\":\"rust-cpu\",\"peakRssKiB\":{rss},\"cases\":[{}]}}",
             cases.join(","));
    Ok(())
}
