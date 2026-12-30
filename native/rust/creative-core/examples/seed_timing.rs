use generatedart_creative_core::seed_words;
use std::{hint::black_box, time::Instant};

const SAMPLES: usize = 40;

fn measure(size: usize) -> (f64, u32) {
    let start = Instant::now();
    let words = black_box(seed_words(black_box(u32::MAX), black_box(size)).unwrap());
    let elapsed = start.elapsed().as_secs_f64() * 1_000.0;
    (elapsed, *words.last().unwrap())
}

fn main() {
    for size in [128, 4096, 65_536] {
        let (cold, tail) = measure(size);
        for _ in 0..8 {
            black_box(measure(size));
        }
        let mut warm = (0..SAMPLES).map(|_| measure(size).0).collect::<Vec<_>>();
        warm.sort_by(f64::total_cmp);
        println!(
            "{{\"words\":{size},\"tail\":{tail},\"samples\":{SAMPLES},\"firstMs\":{cold},\"p50Ms\":{},\"p95Ms\":{}}}",
            (warm[19] + warm[20]) / 2.0,
            warm[37],
        );
    }
    let status = std::fs::read_to_string("/proc/self/status").unwrap_or_default();
    let rss = status
        .lines()
        .find_map(|line| line.strip_prefix("VmHWM:"))
        .and_then(|line| line.split_whitespace().next())
        .and_then(|value| value.parse::<u64>().ok());
    let rss = rss.map_or("null".to_owned(), |value| value.to_string());
    println!("{{\"processPeakRssKib\":{rss}}}");
}
