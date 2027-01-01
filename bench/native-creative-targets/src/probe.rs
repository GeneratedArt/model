mod workload;

use std::collections::BTreeMap;
use std::io::{self, Read};
use std::time::Instant;
use workload::Workload;

fn number<T: std::str::FromStr>(input: &mut std::str::SplitWhitespace<'_>) -> T {
    input
        .next()
        .and_then(|token| token.parse().ok())
        .expect("invalid fixed fixture input")
}

fn main() -> io::Result<()> {
    let mut buffer = String::new();
    io::stdin().read_to_string(&mut buffer)?;
    let mut input = buffer.split_whitespace();
    for _ in 0..number::<usize>(&mut input) {
        let mut state = Workload {
            width: number(&mut input),
            height: number(&mut input),
            seed: number(&mut input),
            particles: Vec::new(),
        };
        let count = number(&mut input);
        let ticks = number::<usize>(&mut input);
        let events = number::<usize>(&mut input);
        let replay: BTreeMap<usize, (i32, i32)> = (0..events)
            .map(|_| (number(&mut input), (number(&mut input), number(&mut input))))
            .collect();
        let start = Instant::now();
        state.initialize(count);
        let initialized = start.elapsed().as_nanos();
        let begin_update = Instant::now();
        for tick in 0..ticks {
            state.tick(replay.get(&tick).copied());
        }
        let updated = begin_update.elapsed().as_nanos();
        print!("{initialized} {updated}");
        for p in &state.particles {
            print!(" {} {} {} {}", p.x, p.y, p.vx, p.vy);
        }
        println!();
    }
    Ok(())
}
