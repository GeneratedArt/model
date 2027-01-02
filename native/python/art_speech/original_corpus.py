"""Produce original English speech fixtures locally with FFmpeg's compiled Flite voice."""

import argparse
from hashlib import sha256
import json
from pathlib import Path
import subprocess
import sys
import wave

from offline_worker import _outside_git, _read_frame
from io import BytesIO
from scoring import Case, score

UTTERANCES = {
    "geometry": ("Keep the center fixed, slow the outer layers and use no red.",
                 ("center fixed", "slow the outer layers", "no red"), ("use red",)),
    "objects": ("Draw thirteen blue cubes to the left of the green sphere.",
                ("thirteen", "blue cubes", "left", "green sphere"), ("thirty", "right")),
    "shader": ("Use a four dimensional rotation and a Fourier transform in a shader.",
               ("four dimensional", "Fourier transform", "shader"), ("three dimensional",)),
    "revision": ("Change only the quaternion rotation. Leave the lighting as it is.",
                 ("only", "quaternion rotation", "leave the lighting"), ()),
}


def render(text, noisy):
    inputs = ["-f", "lavfi", "-i", f"flite=text='{text}':voice=slt"]
    if noisy:
        inputs += ["-f", "lavfi", "-i", "anoisesrc=a=0.075:r=16000:s=93241",
                   "-filter_complex", "[0:a][1:a]amix=duration=first:normalize=0"]
    result = subprocess.run(
        ["ffmpeg", "-nostdin", "-v", "error", *inputs, "-ac", "1", "-ar", "16000",
         "-c:a", "pcm_s16le", "-f", "s16le", "pipe:1"],
        check=True, stdout=subprocess.PIPE, timeout=30,
    )
    pcm = result.stdout
    return pcm[:len(pcm) - len(pcm) % 32]


def generate(target):
    _outside_git(target / "manifest.json")
    if target.stat().st_mode & 0o077:
        raise ValueError("use_an_owner_only_directory")
    rows = []
    for name, (reference, required, forbidden) in UTTERANCES.items():
        for variant in ("clean", "noise"):
            pcm = render(reference, variant == "noise")
            rows.append(write_clip(target, f"{name}-{variant}", pcm, reference, required, forbidden))
    rows.append(write_clip(target, "silence", bytes(32_000), "", (), ()))
    # These are scorer controls with explicit planted errors, never decoder output.
    controls = score((
        Case("en", UTTERANCES["geometry"][0], "Keep the center fixed, slow the outer layers and use red.",
             UTTERANCES["geometry"][1], UTTERANCES["geometry"][2]),
        Case("en", UTTERANCES["objects"][0], "Draw thirty blue cubes to the right of the green sphere.",
             UTTERANCES["objects"][1], UTTERANCES["objects"][2]),
        Case("es", "trece pájaros sin rojo", "treinta pájaros con rojo", ("trece", "sin rojo"), ("con rojo",)),
        Case("fr", "trois formes sans rouge", "trois formes en rouge", ("sans rouge",), ("en rouge",)),
    ))
    with (target / "manifest.json").open("x", encoding="utf-8") as file:
        json.dump({"schemaVersion": 1, "evidenceClass": "synthetic", "audio": rows,
                   "plantedTextErrorControls": controls}, file, ensure_ascii=False, indent=2)
        file.write("\n")


def write_clip(target, name, pcm, reference, required, forbidden):
    if not 32 <= len(pcm) <= 1_920_000 or len(pcm) % 32:
        raise ValueError("invalid_fixture_pcm")
    filename = f"{name}.wav"
    with (target / filename).open("xb") as file, wave.open(file, "wb") as clip:
        clip.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
        clip.writeframes(pcm)
    return {"id": name, "file": filename, "language": "en", "reference": reference,
            "required": required, "forbidden": forbidden, "durationMs": len(pcm) // 32,
            "pcmDigest": "sha256:" + sha256(pcm).hexdigest()}


def stream_fixture(manifest, clip_id, destination):
    manifest = manifest.resolve(strict=True)
    _outside_git(manifest)
    if manifest.parent.stat().st_mode & 0o077:
        raise ValueError("use_an_owner_only_directory")
    with manifest.open(encoding="utf-8") as file:
        corpus = json.load(file)
    if corpus["evidenceClass"] != "synthetic" or clip_id not in (
        "silence", *(f"{name}-{variant}" for name in UTTERANCES for variant in ("clean", "noise"))
    ):
        raise ValueError("unknown_fixture")
    row, = (item for item in corpus["audio"] if item["id"] == clip_id)
    with wave.open(str(manifest.parent / f"{clip_id}.wav"), "rb") as wav:
        if (wav.getframerate(), wav.getnchannels(), wav.getsampwidth()) != (16000, 1, 2):
            raise ValueError("invalid_fixture_pcm")
        pcm = wav.readframes(960_001)
    if "sha256:" + sha256(pcm).hexdigest() != row["pcmDigest"]:
        raise ValueError("fixture_identity_differs")
    frame = json.dumps({"schemaVersion": 1, "clipHandle": clip_id, "language": None,
                        "pcmBytes": len(pcm), "pcmDigest": row["pcmDigest"]}).encode() + b"\n"
    _read_frame(BytesIO(frame), {"maxDurationMs": 60_000})
    destination.write(frame)
    destination.write(pcm)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    make = commands.add_parser("generate")
    make.add_argument("directory", type=Path, help="empty existing owner-only directory outside Git")
    stream = commands.add_parser("frame")
    stream.add_argument("manifest", type=Path)
    stream.add_argument("clip_id")
    args = parser.parse_args()
    if args.command == "generate":
        generate(args.directory.resolve(strict=True))
    else:
        stream_fixture(args.manifest, args.clip_id, sys.stdout.buffer)
