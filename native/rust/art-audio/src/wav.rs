use std::io::{self, Write};

use crate::{Engine, Meter, Refusal, Score, MAX_BLOCK};

#[derive(Debug)]
pub enum RenderError {
    Score(Refusal),
    Output(io::Error),
}

impl From<Refusal> for RenderError {
    fn from(value: Refusal) -> Self {
        Self::Score(value)
    }
}
impl From<io::Error> for RenderError {
    fn from(value: io::Error) -> Self {
        Self::Output(value)
    }
}

impl RenderError {
    pub fn code(&self) -> String {
        match self {
            Self::Score(rule) => format!("{rule:?}"),
            Self::Output(_) => "pcm_write_failed".to_owned(),
        }
    }
}

#[derive(Debug)]
pub struct Report {
    pub frames: u64,
    pub meters: [Meter; 2],
}

fn header(writer: &mut impl Write, frames: u64, rate: u32, channels: u16) -> io::Result<()> {
    let alignment = channels * 2;
    let bytes = frames as u32 * u32::from(alignment);
    writer.write_all(b"RIFF")?;
    writer.write_all(&(36 + bytes).to_le_bytes())?;
    writer.write_all(b"WAVEfmt ")?;
    writer.write_all(&16_u32.to_le_bytes())?;
    writer.write_all(&1_u16.to_le_bytes())?;
    writer.write_all(&channels.to_le_bytes())?;
    writer.write_all(&rate.to_le_bytes())?;
    writer.write_all(&(rate * u32::from(alignment)).to_le_bytes())?;
    writer.write_all(&alignment.to_le_bytes())?;
    writer.write_all(&16_u16.to_le_bytes())?;
    writer.write_all(b"data")?;
    writer.write_all(&bytes.to_le_bytes())
}

pub fn render(
    mut writer: impl Write,
    score: &Score,
    block: usize,
    cancel_at: Option<u64>,
) -> Result<Report, RenderError> {
    let mut engine = Engine::new(score)?;
    if !(1..=MAX_BLOCK).contains(&block) || cancel_at.is_some_and(|at| at >= score.frames) {
        return Err(Refusal::BufferBudget.into());
    }
    let channels = score.layout.channels();
    let frames = cancel_at.map_or(score.frames, |at| {
        score.frames.min(at + u64::from(score.rate / 200))
    });
    header(&mut writer, frames, score.rate, channels as u16)?;
    let mut samples = vec![0.; block * channels];
    let mut pcm = Vec::with_capacity(samples.len() * 2);
    while engine.frames_remaining() != 0 {
        if cancel_at == Some(engine.position()) {
            engine.cancel();
        }
        let count = cancel_at
            .filter(|at| *at > engine.position())
            .map_or(block, |at| block.min((at - engine.position()) as usize));
        let rendered = engine.render(&mut samples[..count * channels])?;
        pcm.clear();
        for sample in samples.iter().take(rendered * channels) {
            pcm.extend_from_slice(&((sample * f32::from(i16::MAX)).round() as i16).to_le_bytes());
        }
        writer.write_all(&pcm)?;
    }
    Ok(Report {
        frames: engine.position(),
        meters: engine.meters,
    })
}

/// Serialize a bounded result from our own spectral stage with a separate peak measurement.
pub(crate) fn filtered(
    mut writer: impl Write,
    rate: u32,
    channels: usize,
    samples: &[f32],
) -> Result<Report, RenderError> {
    if samples.iter().any(|value| !value.is_finite()) {
        return Err(Refusal::NonFinite.into());
    }
    let frames = (samples.len() / channels) as u64;
    let mut meters = [Meter::default(); 2];
    header(&mut writer, frames, rate, channels as u16)?;
    let mut buffer = Vec::with_capacity(MAX_BLOCK * channels * 2);
    for chunk in samples.chunks(MAX_BLOCK * channels) {
        buffer.clear();
        for (i, &value) in chunk.iter().enumerate() {
            let value = f64::from(value);
            let accepted = value.clamp(-crate::LIMIT, crate::LIMIT);
            let meter = &mut meters[i % channels];
            meter.limit_count += u64::from(accepted != value);
            meter.peak = meter.peak.max(accepted.abs());
            meter.sample_sum += accepted;
            meter.samples += 1;
            buffer.extend_from_slice(
                &((accepted * f64::from(i16::MAX)).round() as i16).to_le_bytes(),
            );
        }
        writer.write_all(&buffer)?;
    }
    Ok(Report { frames, meters })
}
