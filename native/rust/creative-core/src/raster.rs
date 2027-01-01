//! Bounded integer render passes matching the published #202 fixture semantics.
pub const MAX_AXIS: usize = 256;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Pass {
    BlurX,
    BlurY,
    Feedback,
    ParticleUpdate,
    Reduce,
}

#[derive(Clone, Copy, Debug)]
pub struct Extent {
    pub width: usize,
    pub height: usize,
}

impl Extent {
    fn count(self) -> Result<usize, &'static str> {
        if !(1..=MAX_AXIS).contains(&self.width) || !(1..=MAX_AXIS).contains(&self.height) {
            return Err("invalid_extent");
        }
        Ok(self.width * self.height)
    }
}

fn check(data: &[u32], count: usize) -> Result<(), &'static str> {
    if data.len() != count || data.iter().any(|&value| value > 255) {
        return Err("invalid_raster_input");
    }
    Ok(())
}

pub fn apply(
    pass: Pass,
    size: Extent,
    source: &[u32],
    prior: Option<&[u32]>,
) -> Result<Vec<u32>, &'static str> {
    let count = size.count()?;
    check(source, count)?;
    if pass == Pass::Feedback {
        let history = prior.ok_or("missing_history")?;
        check(history, count)?;
        return Ok(source
            .iter()
            .zip(history)
            .map(|(a, b)| (a + 3 * b) / 4)
            .collect());
    }
    if prior.is_some() {
        return Err("unexpected_history");
    }
    if pass == Pass::Reduce {
        if count > 256 {
            return Err("reduction_limit");
        }
        return Ok(vec![source.iter().sum()]);
    }
    Ok(source
        .iter()
        .enumerate()
        .map(|(index, value)| {
            let x = index % size.width;
            let y = index / size.width;
            let (left, right) = match pass {
                Pass::BlurX => (
                    y * size.width + x.saturating_sub(1),
                    y * size.width + (x + 1).min(size.width - 1),
                ),
                Pass::BlurY => (
                    y.saturating_sub(1) * size.width + x,
                    (y + 1).min(size.height - 1) * size.width + x,
                ),
                Pass::ParticleUpdate => return (value + 13 + (index % 17) as u32) % 255,
                _ => unreachable!("other passes were resolved before iteration"),
            };
            (source[left] + 2 * value + source[right]) / 4
        })
        .collect())
}

pub fn input(size: Extent, seed: u32) -> Result<(Vec<u32>, Vec<u32>), &'static str> {
    let count = size.count()?;
    let seed = u64::from(seed);
    let source = (0..count)
        .map(|i| ((i as u64 * 31 + (i / size.width) as u64 * 7 + seed) % 251) as u32)
        .collect();
    let history = (0..count)
        .map(|i| ((i as u64 * 19 + seed * 3) % 239) as u32)
        .collect();
    Ok((source, history))
}

pub fn fixture(
    name: &str,
    size: Extent,
    seed: u32,
) -> Result<Vec<(&'static str, Vec<u32>)>, &'static str> {
    if name == "reduction" && size.count()? > 256 {
        return Err("reduction_limit");
    }
    let (source, history) = input(size, seed)?;
    match name {
        "blur-x" => Ok(vec![("blur-x", apply(Pass::BlurX, size, &source, None)?)]),
        "blur" => {
            let horizontal = apply(Pass::BlurX, size, &source, None)?;
            let vertical = apply(Pass::BlurY, size, &horizontal, None)?;
            Ok(vec![("blur-x", horizontal), ("blur-y", vertical)])
        }
        "feedback" => {
            let first = apply(Pass::Feedback, size, &source, Some(&history))?;
            let second = apply(Pass::Feedback, size, &source, Some(&first))?;
            Ok(vec![("feedback", first), ("feedback-repeat", second)])
        }
        "particles" => Ok(vec![(
            "particle-update",
            apply(Pass::ParticleUpdate, size, &source, None)?,
        )]),
        "reduction" => Ok(vec![("reduce", apply(Pass::Reduce, size, &source, None)?)]),
        _ => Err("unknown_raster_fixture"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_pixel_convolution_and_feedback_preserve_constant_input() {
        let size = Extent {
            width: 1,
            height: 1,
        };
        assert_eq!(apply(Pass::BlurX, size, &[255], None), Ok(vec![255]));
        assert_eq!(apply(Pass::BlurY, size, &[97], None), Ok(vec![97]));
        assert_eq!(
            apply(Pass::Feedback, size, &[97], Some(&[97])),
            Ok(vec![97])
        );
        assert_eq!(apply(Pass::Reduce, size, &[255], None), Ok(vec![255]));
    }

    #[test]
    fn bounds_and_arithmetic_refuse_invalid_data_before_rendering() {
        let size = Extent {
            width: 1,
            height: 1,
        };
        assert_eq!(
            apply(Pass::BlurX, size, &[u32::MAX], None),
            Err("invalid_raster_input")
        );
        assert_eq!(
            apply(Pass::Feedback, size, &[7], None),
            Err("missing_history")
        );
        assert_eq!(
            apply(Pass::Feedback, size, &[7], Some(&[])),
            Err("invalid_raster_input")
        );
        assert_eq!(
            input(
                Extent {
                    width: usize::MAX,
                    height: 2
                },
                0
            ),
            Err("invalid_extent")
        );
        assert_eq!(
            fixture(
                "reduction",
                Extent {
                    width: 17,
                    height: 17
                },
                0
            ),
            Err("reduction_limit")
        );
    }

    #[test]
    fn bounded_blur_preserves_range_and_transposes_at_maximum_axis() {
        let size = Extent {
            width: MAX_AXIS,
            height: 7,
        };
        let transposed = Extent {
            width: size.height,
            height: size.width,
        };
        let transpose = |input: &[u32]| {
            (0..input.len())
                .map(|i| input[(i % size.height) * size.width + i / size.height])
                .collect::<Vec<_>>()
        };
        for seed in [0, 0x9e3779b9, 0x85ebca6b, u32::MAX] {
            let (source, _) = input(size, seed).unwrap();
            let horizontal = apply(Pass::BlurX, size, &source, None).unwrap();
            assert!(horizontal.iter().all(|&value| value <= 250));
            assert_eq!(
                apply(Pass::BlurY, transposed, &transpose(&source), None),
                Ok(transpose(&horizontal))
            );
        }
    }

    #[test]
    fn clamped_border_is_distinct_from_wrapping_and_ordered_feedback_is_stable() {
        let size = Extent {
            width: 3,
            height: 1,
        };
        assert_eq!(
            apply(Pass::BlurX, size, &[9, 0, 3], None),
            Ok(vec![6, 3, 2])
        );
        assert_eq!(
            apply(Pass::Feedback, size, &[8, 24, 40], Some(&[24, 8, 16])),
            Ok(vec![20, 12, 22])
        );
        assert_eq!(
            fixture("blur", size, u32::MAX),
            fixture("blur", size, u32::MAX)
        );
    }
}
