//! Optional CPU kernel for +j orthographic rays with an axis-aligned w/i/j slice.
//! Output is row-major little-endian u16, with 65535 for no finite-cap candidate.
use std::io::{self, Write};
use std::str::FromStr;

struct View {
    size: usize,
    span: f64,
    start: f64,
    length: f64,
    samples: u16,
    cap: u16,
    bailout: f64,
    offset: f64,
    constant: [f64; 4],
}

fn next<T: FromStr>(
    args: &mut impl Iterator<Item = String>,
    low: T,
    high: T,
) -> Result<T, &'static str>
where
    T: PartialOrd,
{
    let value = args
        .next()
        .and_then(|arg| arg.parse::<T>().ok())
        .ok_or("missing or malformed argument")?;
    if !(low..=high).contains(&value) {
        return Err("argument outside its bounded range");
    }
    Ok(value)
}

fn settings() -> Result<View, &'static str> {
    let args = &mut std::env::args().skip(1);
    let view = View {
        size: next(args, 2, 256)?,
        span: next(args, 1e-8, 8.0)?,
        start: next(args, -4.0, 4.0)?,
        length: next(args, 0.001, 4.0)?,
        samples: next(args, 2, 256)?,
        cap: next(args, 1, 512)?,
        bailout: next(args, 2.0, 8.0)?,
        offset: next(args, -4.0, 4.0)?,
        constant: [
            next(args, -8.0, 8.0)?,
            next(args, -8.0, 8.0)?,
            next(args, -8.0, 8.0)?,
            next(args, -8.0, 8.0)?,
        ],
    };
    if args.next().is_some() {
        return Err("unexpected argument");
    }
    if view.constant.iter().map(|x| x * x).sum::<f64>() > view.bailout * view.bailout {
        return Err("constant exceeds escape bound");
    }
    if view.size.pow(2) * usize::from(view.samples) * usize::from(view.cap) > 40_000_000 {
        return Err("ray work budget");
    }
    Ok(view)
}

fn candidate(view: &View, mut w: f64, mut i: f64, mut j: f64) -> bool {
    let mut k = view.offset;
    let [a, b, c, d] = view.constant;
    let radius_squared = view.bailout * view.bailout;
    for _ in 0..view.cap {
        (w, i, j, k) = (
            w * w - i * i - j * j - k * k + a,
            2.0 * w * i + b,
            2.0 * w * j + c,
            2.0 * w * k + d,
        );
        if w * w + i * i + j * j + k * k > radius_squared {
            return false;
        }
    }
    true
}

fn render(view: &View, mut output: impl Write) -> io::Result<()> {
    for row in 0..view.size {
        let i = (row as f64 + 0.5 - view.size as f64 / 2.0) * view.span / view.size as f64;
        for col in 0..view.size {
            let w = (col as f64 + 0.5 - view.size as f64 / 2.0) * view.span / view.size as f64;
            let sample = (0..view.samples)
                .find(|&index| {
                    let distance = view.length * f64::from(index) / f64::from(view.samples - 1);
                    candidate(view, w, i, view.start + distance)
                })
                .unwrap_or(u16::MAX);
            output.write_all(&sample.to_le_bytes())?;
        }
    }
    output.flush()
}

fn main() -> Result<(), String> {
    let view = settings()?;
    render(&view, io::BufWriter::new(io::stdout().lock())).map_err(|error| error.to_string())
}
