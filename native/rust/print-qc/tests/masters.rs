use flate2::{write::ZlibEncoder, Compression};
use generatedart_print_qc::{verify, Crop, Error, MasterKey, PrintSpec};
use sha2::{Digest, Sha256};
use std::io::{Cursor, Read, Write};

fn chunk(kind: &[u8; 4], bytes: &[u8]) -> Vec<u8> {
    let mut payload = kind.to_vec();
    payload.extend_from_slice(bytes);
    let mut out = (bytes.len() as u32).to_be_bytes().to_vec();
    out.extend_from_slice(&payload);
    out.extend(crc32fast::hash(&payload).to_be_bytes());
    out
}

fn fixture(w: u32, h: u32, filter: u8, rows: u32, colour: &[u8; 4]) -> Vec<u8> {
    let mut png = vec![137, 80, 78, 71, 13, 10, 26, 10];
    let mut head = w.to_be_bytes().to_vec();
    head.extend(h.to_be_bytes());
    head.extend([8, 2, 0, 0, 0]);
    png.extend(chunk(b"IHDR", &head));
    png.extend(chunk(
        colour,
        if colour == b"sRGB" {
            &[0]
        } else {
            &[0, 0, 0, 0]
        },
    ));
    let mut zlib = ZlibEncoder::new(Vec::new(), Compression::fast());
    let mut scanline = vec![0x4c; w as usize * 3 + 1];
    scanline[0] = filter;
    for _ in 0..rows {
        zlib.write_all(&scanline).unwrap();
    }
    let encoded = zlib.finish().unwrap();
    // IDAT boundaries deliberately do not align with the compressed stream.
    for part in encoded.chunks(127) {
        png.extend(chunk(b"IDAT", part));
    }
    png.extend(chunk(b"IEND", &[]));
    png
}

fn spec(bytes: &[u8], width: u32, height: u32) -> PrintSpec {
    let crop = Crop {
        scale: 1000,
        x: 0,
        y: 0,
    };
    PrintSpec {
        key: MasterKey {
            piece: "fixture".into(),
            variant: "unframed".into(),
            release: [42; 32],
            engine: "1.0.0".into(),
            crop: crop.digest().unwrap(),
        },
        crop,
        width,
        height,
        trim_mils: [width, height],
        inset_mils: 1,
        minimum_ppi: 300,
        sample: false,
        stored_sha256: Sha256::digest(bytes).into(),
        stored_bytes: bytes.len() as u64,
    }
}

#[test]
fn product_size_stream_and_exact_copy() {
    let png = fixture(3600, 4800, 0, 4800, b"sRGB");
    let expected = spec(&png, 3600, 4800);
    let checked = verify(&expected, Cursor::new(&png)).unwrap();
    assert_eq!(checked.bytes(), png.len() as u64);
    checked
        .verify_copy(&expected.key, Cursor::new(&png))
        .unwrap();
    for key in [
        MasterKey {
            release: [1; 32],
            ..expected.key.clone()
        },
        MasterKey {
            crop: [1; 32],
            ..expected.key.clone()
        },
    ] {
        assert_eq!(
            checked.verify_copy(&key, Cursor::new(&png)),
            Err(Error::Identity)
        );
    }
    let mut changed = png.clone();
    changed[45] ^= 1;
    assert_eq!(
        checked.verify_copy(&expected.key, Cursor::new(changed)),
        Err(Error::Identity)
    );
    assert_eq!(
        checked.verify_copy(&expected.key, io_empty()),
        Err(Error::Identity)
    );
}

fn io_empty() -> impl Read {
    std::io::empty()
}

#[test]
fn malformed_and_overlong_streams() {
    let good = fixture(30, 40, 0, 40, b"sRGB");
    let mut crc = good.clone();
    crc[29] ^= 1;
    let mut trailing = good.clone();
    trailing.push(1);
    for (bytes, error) in [
        (crc, Error::Crc),
        (trailing, Error::Trailing),
        (fixture(30, 40, 5, 40, b"sRGB"), Error::PixelStream),
        (fixture(30, 40, 0, 39, b"sRGB"), Error::PixelStream),
        (fixture(30, 40, 0, 60000, b"sRGB"), Error::PixelStream),
        (fixture(30, 40, 0, 40, b"iCCP"), Error::UnsupportedProfile),
        (fixture(30, 40, 0, 40, b"tEXt"), Error::Chunk),
        (fixture(31, 40, 0, 40, b"sRGB"), Error::Dimensions),
    ] {
        assert_eq!(
            verify(&spec(&bytes, 30, 40), Cursor::new(bytes)),
            Err(error)
        );
    }
    assert_eq!(verify(&spec(&[], 30, 40), io_empty()), Err(Error::Input));
}

#[test]
fn crop_geometry_and_canonical_digest() {
    let crop = Crop {
        scale: 1100,
        x: 101,
        y: 0,
    };
    assert_eq!(crop.digest(), Err(Error::Crop));
    let bytes = fixture(30, 40, 0, 40, b"sRGB");
    let mut expected = spec(&bytes, 30, 40);
    assert_eq!(
        expected.key.crop,
        <[u8; 32]>::from(Sha256::digest(b"{\"scale\":1000,\"x\":0,\"y\":0}"))
    );
    expected.trim_mils = [1000, 1000];
    assert_eq!(
        verify(&expected, Cursor::new(&bytes)),
        Err(Error::PrintGeometry)
    );
    expected.sample = true;
    assert_eq!(verify(&expected, Cursor::new(&bytes)), Err(Error::Sample));
}

#[test]
fn independent_python_fixture() {
    let bytes = include_bytes!("../fixtures/unframed.png");
    let expected = spec(bytes, 30, 40);
    let verified = verify(&expected, Cursor::new(bytes)).unwrap();
    assert_eq!(verified.bytes(), bytes.len() as u64);
}
