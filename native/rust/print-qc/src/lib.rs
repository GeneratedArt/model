#![forbid(unsafe_code)]

use flate2::{Decompress, FlushDecompress, Status};
use sha2::{Digest, Sha256};
use std::io::{self, Read};

const MAX_FILE: u64 = 64 * 1024 * 1024;
const MAX_PIXELS: u64 = 24_000_000;
const BLOCK: usize = 8192;
const PNG: [u8; 8] = [137, 80, 78, 71, 13, 10, 26, 10];

#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    Input,
    Png,
    Dimensions,
    Limit,
    Chunk,
    Crc,
    Colour,
    UnsupportedProfile,
    PixelStream,
    Trailing,
    Crop,
    PrintGeometry,
    Identity,
    Sample,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Crop {
    pub scale: u32,
    pub x: u32,
    pub y: u32,
}

impl Crop {
    pub fn digest(self) -> Result<[u8; 32], Error> {
        let Self { scale, x, y } = self;
        if !(1000..=4000).contains(&scale) || x > scale - 1000 || y > scale - 1000 {
            return Err(Error::Crop);
        }
        let canonical = format!(r#"{{"scale":{scale},"x":{x},"y":{y}}}"#);
        Ok(Sha256::digest(canonical.as_bytes()).into())
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MasterKey {
    pub piece: String,
    pub variant: String,
    pub release: [u8; 32],
    pub engine: String,
    pub crop: [u8; 32],
}

pub struct PrintSpec {
    pub key: MasterKey,
    pub crop: Crop,
    pub width: u32,
    pub height: u32,
    /// Physical trim and safe inset, in thousandths of an inch.
    pub trim_mils: [u32; 2],
    pub inset_mils: u32,
    pub minimum_ppi: u32,
    pub sample: bool,
    pub stored_sha256: [u8; 32],
    pub stored_bytes: u64,
}

#[derive(Debug, PartialEq, Eq)]
pub struct VerifiedMaster {
    key: MasterKey,
    sha256: [u8; 32],
    bytes: u64,
}

impl VerifiedMaster {
    pub fn sha256(&self) -> [u8; 32] {
        self.sha256
    }

    pub fn bytes(&self) -> u64 {
        self.bytes
    }

    /// The order copies the approved bytes with the same release, engine, variant and crop.
    pub fn verify_copy(&self, key: &MasterKey, mut input: impl Read) -> Result<(), Error> {
        if key != &self.key {
            return Err(Error::Identity);
        }
        let mut hash = Sha256::new();
        let size = io::copy(&mut input.by_ref().take(self.bytes + 1), &mut hash)
            .map_err(|_| Error::Input)?;
        if size != self.bytes || <[u8; 32]>::from(hash.finalize()) != self.sha256 {
            return Err(Error::Identity);
        }
        Ok(())
    }
}

struct Stream<R> {
    input: R,
    hash: Sha256,
    bytes: u64,
}

impl<R: Read> Stream<R> {
    fn take(&mut self, data: &mut [u8]) -> Result<(), Error> {
        self.bytes += data.len() as u64;
        if self.bytes > MAX_FILE {
            return Err(Error::Limit);
        }
        self.input.read_exact(data).map_err(|_| Error::Input)?;
        self.hash.update(data);
        Ok(())
    }
}

struct Scanlines {
    inflater: Decompress,
    row: u64,
    expected: u64,
    done: bool,
}

impl Scanlines {
    fn push(&mut self, mut input: &[u8]) -> Result<(), Error> {
        let mut out = [0; BLOCK];
        loop {
            if self.done {
                return if input.is_empty() {
                    Ok(())
                } else {
                    Err(Error::PixelStream)
                };
            }
            let start = self.inflater.total_out();
            let consumed = self.inflater.total_in();
            let status = self
                .inflater
                .decompress(input, &mut out, FlushDecompress::None)
                .map_err(|_| Error::PixelStream)?;
            let end = self.inflater.total_out();
            let used = (self.inflater.total_in() - consumed) as usize;
            if end > self.expected {
                return Err(Error::PixelStream);
            }
            if end == start && used == 0 && status != Status::StreamEnd {
                return if input.is_empty() {
                    Ok(())
                } else {
                    Err(Error::PixelStream)
                };
            }
            let first_filter = start.div_ceil(self.row) * self.row;
            for at in (first_filter..end).step_by(self.row as usize) {
                if out[(at - start) as usize] > 4 {
                    return Err(Error::PixelStream);
                }
            }
            input = &input[used..];
            self.done = status == Status::StreamEnd;
        }
    }
}

fn dimensions(spec: &PrintSpec) -> Result<(), Error> {
    let (w, h) = (u64::from(spec.width), u64::from(spec.height));
    let [tw, th] = spec.trim_mils.map(u64::from);
    if w == 0 || h == 0 || w * h > MAX_PIXELS || spec.stored_bytes > MAX_FILE {
        return Err(Error::Limit);
    }
    let ppi = u64::from(spec.minimum_ppi);
    if ppi == 0
        || tw.min(th) <= u64::from(spec.inset_mils) * 2
        || w * th != h * tw
        || w * 1000 < tw * ppi
        || h * 1000 < th * ppi
    {
        return Err(Error::PrintGeometry);
    }
    Ok(())
}

pub fn verify(spec: &PrintSpec, input: impl Read) -> Result<VerifiedMaster, Error> {
    if spec.sample {
        return Err(Error::Sample);
    }
    if spec.crop.digest()? != spec.key.crop {
        return Err(Error::Crop);
    }
    dimensions(spec)?;
    let mut stream = Stream {
        input,
        hash: Sha256::new(),
        bytes: 0,
    };
    let mut signature = [0; 8];
    stream.take(&mut signature)?;
    if signature != PNG {
        return Err(Error::Png);
    }

    let mut seen: Vec<[u8; 4]> = Vec::new();
    let mut pixels: Option<Scanlines> = None;
    let mut started = false;
    let mut buffer = [0; BLOCK];
    loop {
        let mut header = [0; 8];
        stream.take(&mut header)?;
        let size = u32::from_be_bytes(header[..4].try_into().unwrap()) as usize;
        let kind: [u8; 4] = header[4..].try_into().unwrap();
        let size_ok = match &kind {
            b"IHDR" => size == 13 && seen.is_empty(),
            b"sRGB" => size == 1,
            b"iCCP" => (4..=BLOCK).contains(&size),
            b"gAMA" => size == 4,
            b"cHRM" => size == 32,
            b"pHYs" => size == 9,
            b"IDAT" => seen.contains(b"sRGB"),
            b"IEND" => size == 0 && started,
            _ => false,
        };
        if !size_ok || (seen.is_empty() && kind != *b"IHDR") {
            return Err(Error::Chunk);
        }
        if kind != *b"IDAT" && kind != *b"IEND" && (started || seen.contains(&kind)) {
            return Err(Error::Chunk);
        }
        if size as u64 > MAX_FILE - stream.bytes {
            return Err(Error::Limit);
        }
        let mut crc = crc32fast::Hasher::new();
        crc.update(&kind);
        if kind == *b"IDAT" {
            let rows = pixels.as_mut().ok_or(Error::Chunk)?;
            started = true;
            let mut left = size;
            while left != 0 {
                let step = left.min(BLOCK);
                let bytes = &mut buffer[..step];
                stream.take(bytes)?;
                crc.update(bytes);
                rows.push(bytes)?;
                left -= step;
            }
        } else {
            let data = &mut buffer[..size];
            stream.take(data)?;
            crc.update(data);
        }

        let mut expected = [0; 4];
        stream.take(&mut expected)?;
        if crc.finalize() != u32::from_be_bytes(expected) {
            return Err(Error::Crc);
        }
        match &kind {
            b"IHDR" => {
                let width = u32::from_be_bytes(buffer[..4].try_into().unwrap());
                let height = u32::from_be_bytes(buffer[4..8].try_into().unwrap());
                if (width, height) != (spec.width, spec.height) {
                    return Err(Error::Dimensions);
                }
                let channels = match buffer[9] {
                    2 => 3,
                    6 => 4,
                    _ => return Err(Error::Png),
                };
                if buffer[8] != 8 || buffer[10..13] != [0, 0, 0] {
                    return Err(Error::Png);
                }
                let row = u64::from(width) * channels + 1;
                pixels = Some(Scanlines {
                    inflater: Decompress::new(true),
                    row,
                    expected: row * u64::from(height),
                    done: false,
                });
            }
            b"sRGB" if buffer[0] > 3 => return Err(Error::Colour),
            b"gAMA" if u32::from_be_bytes(buffer[..4].try_into().unwrap()) != 45_455 => {
                return Err(Error::Colour)
            }
            b"cHRM" => {
                let srgb = [
                    31_270, 32_900, 64_000, 33_000, 30_000, 60_000, 15_000, 6_000,
                ];
                let actual = buffer[..32]
                    .chunks_exact(4)
                    .map(|v| u32::from_be_bytes(v.try_into().unwrap()));
                if actual.ne(srgb) {
                    return Err(Error::Colour);
                }
            }
            // This qualification profile supports the standard sRGB chunk only.
            // A named or embedded profile alone cannot prove the print colour space.
            b"iCCP" => return Err(Error::UnsupportedProfile),
            b"IEND" => break,
            _ => {}
        }
        if kind != *b"IDAT" {
            seen.push(kind);
        }
    }

    let rows = pixels.ok_or(Error::PixelStream)?;
    if !rows.done || rows.inflater.total_out() != rows.expected {
        return Err(Error::PixelStream);
    }
    if stream
        .input
        .read(&mut signature[..1])
        .map_err(|_| Error::Input)?
        != 0
    {
        return Err(Error::Trailing);
    }
    let sha256 = stream.hash.finalize().into();
    if sha256 != spec.stored_sha256 || stream.bytes != spec.stored_bytes {
        return Err(Error::Identity);
    }
    Ok(VerifiedMaster {
        key: spec.key.clone(),
        sha256,
        bytes: stream.bytes,
    })
}
