//! Version 1 deterministic primitives. This crate uses only safe Rust and the standard library.
pub mod raster;
pub const MAX_ITEMS: usize = 65_536;
pub const VERSION: u32 = 1;

#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    InvalidSeed,
    WorkLimit,
    InvalidPoint,
    InvalidNumber,
}

impl Refusal {
    pub fn code(&self) -> &'static str {
        match self {
            Self::InvalidSeed => "invalid_seed",
            Self::WorkLimit => "work_limit",
            Self::InvalidPoint => "invalid_point",
            Self::InvalidNumber => "invalid_number",
        }
    }
}

pub fn first_eight(hash: &str) -> Result<u32, Refusal> {
    if hash.len() != 66
        || !hash.starts_with("0x")
        || !hash.as_bytes()[2..]
            .iter()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(c))
    {
        return Err(Refusal::InvalidSeed);
    }
    u32::from_str_radix(&hash[2..10], 16).map_err(|_| Refusal::InvalidSeed)
}

pub fn seed_words(seed: u32, count: usize) -> Result<Vec<u32>, Refusal> {
    if count > MAX_ITEMS {
        return Err(Refusal::WorkLimit);
    }
    let mut state = seed;
    let mut words = Vec::with_capacity(count);
    for _ in 0..count {
        state = state.wrapping_add(0x6d2b79f5);
        let mut t = (state ^ (state >> 15)).wrapping_mul(state | 1);
        t ^= t.wrapping_add((t ^ (t >> 7)).wrapping_mul(t | 61));
        words.push(t ^ (t >> 14));
    }
    Ok(words)
}

pub fn twice_signed_area(points: &[[i32; 2]]) -> Result<i128, Refusal> {
    if points.len() < 3 || points.len() > MAX_ITEMS {
        return Err(Refusal::WorkLimit);
    }
    if points
        .iter()
        .flatten()
        .any(|&v| !(-1_000_000..=1_000_000).contains(&v))
    {
        return Err(Refusal::InvalidPoint);
    }
    Ok(points
        .iter()
        .zip(points.iter().cycle().skip(1))
        .map(|([x, y], [a, b])| i128::from(*x) * i128::from(*b) - i128::from(*y) * i128::from(*a))
        .sum())
}

/// Normalize a validated series into an exact declared f64 range. Constant series
/// return zeros. The operation has no authority to alter a manifest or its digest.
pub fn normalize(values: &[f64]) -> Result<Vec<f64>, Refusal> {
    if values.is_empty() || values.len() > MAX_ITEMS {
        return Err(Refusal::WorkLimit);
    }
    if values
        .iter()
        .any(|&v| !v.is_finite() || v.abs() > 1e12 || (v == 0.0 && v.is_sign_negative()))
    {
        return Err(Refusal::InvalidNumber);
    }
    let lo = values.iter().copied().fold(f64::INFINITY, f64::min);
    let hi = values.iter().copied().fold(f64::NEG_INFINITY, f64::max);
    if lo == hi {
        return Ok(vec![0.0; values.len()]);
    }
    Ok(values.iter().map(|&v| (v - lo) / (hi - lo)).collect())
}

/// Canonical bytes of the integer-only fixture envelope. The existing host
/// hashes these bytes in its own domain and retains opaque token identity.
pub fn canonical_words(words: &[u32]) -> Result<String, Refusal> {
    if words.len() > MAX_ITEMS {
        return Err(Refusal::WorkLimit);
    }
    use std::fmt::Write;
    let mut out = String::from("{\"version\":1,\"words\":[");
    for (i, word) in words.iter().enumerate() {
        if i != 0 {
            out.push(',');
        }
        write!(&mut out, "{word}").expect("writing to a String");
    }
    out.push_str("]}");
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_wrap_and_orientation() {
        assert_eq!(seed_words(0, 3).unwrap(), [1144304738, 1416247, 958946056]);
        assert_eq!(twice_signed_area(&[[0, 0], [4, 0], [4, 3], [0, 3]]), Ok(24));
        assert_eq!(
            twice_signed_area(&[[0, 3], [4, 3], [4, 0], [0, 0]]),
            Ok(-24)
        );
        assert_eq!(
            canonical_words(&[1, 0, u32::MAX]).unwrap(),
            "{\"version\":1,\"words\":[1,0,4294967295]}"
        );
    }
    #[test]
    fn budget_and_float_semantics() {
        assert_eq!(seed_words(0, MAX_ITEMS + 1), Err(Refusal::WorkLimit));
        assert_eq!(normalize(&[-0.0, 0.0]), Err(Refusal::InvalidNumber));
        assert_eq!(normalize(&[f64::INFINITY]), Err(Refusal::InvalidNumber));
        assert_eq!(normalize(&[-2.0, 0.0, 2.0]).unwrap(), [0.0, 0.5, 1.0]);
    }

    #[test]
    fn maximum_size_is_a_deterministic_extension_of_shorter_runs() {
        for seed in [0, 1, 0x80000000, u32::MAX] {
            let words = seed_words(seed, MAX_ITEMS).unwrap();
            assert_eq!(words.len(), MAX_ITEMS);
            assert_eq!(words[..253], seed_words(seed, 253).unwrap());
        }
    }

    #[test]
    fn area_reverses_and_is_translation_invariant() {
        for extent in [1, 3, 257, 65_536] {
            let ring = [[0, 0], [extent, 0], [extent, extent], [0, extent]];
            let translated = ring.map(|[x, y]| [x - 617, y + 731]);
            let mut reversed = translated;
            reversed.reverse();
            let expected = 2 * i128::from(extent).pow(2);
            assert_eq!(twice_signed_area(&ring), Ok(expected));
            assert_eq!(twice_signed_area(&translated), Ok(expected));
            assert_eq!(twice_signed_area(&reversed), Ok(-expected));
        }
    }
}
