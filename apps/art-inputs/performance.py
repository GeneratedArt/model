"""Render an original offline data performance with one picture and audio clock."""

import argparse
import hashlib
import json
import os
from pathlib import Path
from fractions import Fraction
import shutil
import subprocess
from tempfile import TemporaryDirectory
import wave

from bootstrap import ROOT, connect

connect()

from art_inputs import InputError, strict_json
from bioart import Grant
from picker import SELF_DESCRIBING, load_local
from timeline import FPS, RATE, LocalFixture, assemble, default_recipe


def run_tool(cmd, *, capture=True):
    try:
        return subprocess.run(
            cmd, check=True, capture_output=capture, timeout=70,
        ).stdout
    except (OSError, subprocess.SubprocessError):
        raise InputError("offline_runtime_refused") from None


def write_json(path, data):
    with path.open("x", encoding="utf-8") as file:
        json.dump(data, file, allow_nan=False, sort_keys=True, indent=2)
        file.write("\n")


def digest(path):
    with path.open("rb") as stream:
        return "sha256:" + hashlib.file_digest(stream, "sha256").hexdigest()


def inspect_movie(directory, score, native_clock):
    movie = directory / "performance.mov"
    streams = json.loads(run_tool([
        "ffprobe", "-v", "error", "-show_streams", "-of", "json", str(movie),
    ]))["streams"]
    picture = next((stream for stream in streams if stream["codec_type"] == "video"), None)
    audio = next((stream for stream in streams if stream["codec_type"] == "audio"), None)
    width, height = score["size"]
    count = score["videoFrames"]
    frames = score["audioSamples"]
    if len(streams) != 2 or not picture or not audio or (
        picture["width"], picture["height"], Fraction(picture["avg_frame_rate"])
    ) != (width, height, Fraction(*FPS)) or audio["codec_name"] != "pcm_s16le":
        raise InputError("performance_tracks")
    frame_pts = json.loads(run_tool([
        "ffprobe", "-v", "error", "-select_streams", "v:0", "-show_frames",
        "-show_entries", "frame=pts", "-of", "json", str(movie),
    ]))["frames"]
    scale = Fraction(picture["time_base"])
    actual = [int(row["pts"]) * scale for row in frame_pts]
    expected = [Fraction(i * FPS[1], FPS[0]) for i in range(count)]
    actual_samples = [int(pts * RATE) for pts in actual]
    if actual != expected or actual_samples != native_clock["boundaries"][:-1]:
        raise InputError("performance_pts")
    packets = json.loads(run_tool([
        "ffprobe", "-v", "error", "-select_streams", "a:0", "-show_packets",
        "-show_entries", "packet=pts,duration", "-of", "json", str(movie),
    ]))["packets"]
    audio_scale = Fraction(audio["time_base"])
    cursor = Fraction(0)
    for packet in packets:
        pts = int(packet["pts"]) * audio_scale
        duration = int(packet["duration"]) * audio_scale
        if pts != cursor or duration <= 0 or (duration * RATE).denominator != 1:
            raise InputError("performance_audio_pts")
        cursor += duration
    if cursor != Fraction(frames, RATE) or cursor != count * Fraction(FPS[1], FPS[0]):
        raise InputError("performance_audio_length")
    audio_bytes = run_tool([
        "ffmpeg", "-v", "error", "-nostdin", "-i", str(movie), "-map", "0:a:0",
        "-c:a", "pcm_s16le", "-f", "s16le", "-",
    ])
    with wave.open(str(directory / "sound.wav"), "rb") as wav:
        if (wav.getframerate(), wav.getnchannels(), wav.getsampwidth(), wav.getnframes()) != (RATE, 2, 2, frames):
            raise InputError("performance_audio_header")
        if audio_bytes != wav.readframes(frames):
            raise InputError("performance_pcm_changed")
    first = next((i // 4 for i, byte in enumerate(audio_bytes) if byte), None)
    cue = min((item["sample"] for item in score["audioCues"] if item["control"] == "gain" and item["value"] > 0),
              default=None)
    if (cue is None and first is not None) or (cue is not None and (first is None or not cue <= first <= cue + 128)):
        raise InputError("performance_audio_before_cue")
    decoded = directory / "decoded.rgb"
    run_tool([
        "ffmpeg", "-v", "error", "-nostdin", "-n", "-i", str(movie), "-map", "0:v:0",
        "-pix_fmt", "rgb24", "-f", "rawvideo", str(decoded),
    ])
    if decoded.stat().st_size != count * width * height * 3 or digest(decoded) != digest(directory / "visual.rgb"):
        raise InputError("performance_picture_changed")
    return {
        "videoFrameCount": count, "audioSampleCount": frames,
        "audioPackets": len(packets), "sampleAlignedPTS": True, "losslessRGB": True, "losslessPCM": True,
        "firstAudibleSample": first, "firstGainCue": cue, "silent": first is None,
    }


def render(recipe, output, rust_binary, *, replacement=None, block=257):
    # The sealed timeline contains approved synthetic controls only. It never contains a
    # local filename, source identifier, absolute observation time or raw input samples.
    plan = assemble(recipe, replacement=replacement)
    output.mkdir()
    with TemporaryDirectory(prefix="stage-", dir=output) as name:
        work = Path(name)
        write_json(work / "timeline.json", plan)
        run_tool([
            "node", str(ROOT / "labs/live-art-programs/src/sensor-export.ts"),
            str(work / "timeline.json"), str(work),
        ])
        score = json.loads((work / "score.json").read_text())
        count = plan["clock"]["frames"]
        audio = str(Path(rust_binary).resolve())
        native_clock = json.loads(run_tool([
            audio, "--clock", str(RATE), str(FPS[0]), str(FPS[1]), str(count),
        ]))
        if native_clock["boundaries"] != [row["sample"] for row in plan["timeline"]] + [score["audioSamples"]]:
            raise InputError("native_performance_clock")
        native = json.loads(run_tool([
            audio, "--graph", str(work / "sound.graph"), str(work / "sound.wav"),
            str(block), "mute" if plan["mute"] else "synthesize",
        ]))
        if native["frames"] != score["audioSamples"] or any(native["preLimitCount"]):
            raise InputError("performance_audio_bounds")
        width, height = score["size"]
        run_tool([
            "ffmpeg", "-v", "error", "-nostdin", "-n",
            "-f", "rawvideo", "-pixel_format", "rgb24", "-video_size", f"{width}x{height}",
            "-framerate", f"{FPS[0]}/{FPS[1]}", "-i", str(work / "visual.rgb"),
            "-i", str(work / "sound.wav"), "-map", "0:v:0", "-map", "1:a:0", "-c:v",
            "libx264rgb", "-preset", "fast", "-crf", "0", "-threads", "1",
            "-c:a", "pcm_s16le", "-video_track_timescale", str(FPS[0]),
            "-map_metadata", "-1", str(work / "performance.mov"),
        ])
        decoded = inspect_movie(work, score, native_clock)
        if decoded["silent"] != (plan["mute"] or decoded["firstGainCue"] is None):
            raise InputError("performance_mute")
        write_json(work / "recipe.json", recipe)
        exports = (
            "performance.mov", "sound.wav", "sound.graph", "preview.svg", "preview.png",
            "timeline.json", "score.json", "recipe.json", "visual.hydra.js", "score.scd",
            "voice.dsp", "offline-audio.json",
        )
        receipt = {
            "version": 1, "evidenceClass": "synthetic", "audio": native, "clock": native_clock,
            "sourceLanes": len(plan["hues"]), "decoded": decoded,
            "assets": {asset: {"digest": digest(work / asset), "bytes": (work / asset).stat().st_size}
                       for asset in exports},
        }
        write_json(work / "evidence.json", receipt)
        for asset in (*exports, "evidence.json"):
            os.link(work / asset, output / asset)
    return receipt


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--binary", required=True, type=Path, help="Approved local generatedart-art-audio executable")
    parser.add_argument("--recipe", type=Path, help="Previously exported bounded mapping recipe")
    parser.add_argument("--muted", action="store_true")
    parser.add_argument("--block", type=int, default=257)
    parser.add_argument("--local-directory", type=Path)
    parser.add_argument("--local-file", help="Replace the first lane with an explicitly approved self-describing fixture")
    parser.add_argument("--approve-synthetic-file", action="store_true")
    args = parser.parse_args()
    try:
        recipe = default_recipe()
        if args.recipe is not None:
            with args.recipe.open("rb") as file:
                raw = file.read(32769)
            if len(raw) > 32768:
                raise InputError("performance_recipe_bytes")
            recipe = strict_json(raw)
        if type(recipe) is not dict:
            raise InputError("invalid_performance_recipe")
        if args.muted:
            recipe = {**recipe, "mute": True}
        replacement = None
        if args.local_file is not None:
            if args.local_directory is None or args.local_file.rsplit(".", 1)[-1] not in SELF_DESCRIBING:
                raise InputError("performance_local_adapter")
            dataset = load_local(args.local_directory, args.local_file,
                                 approved_synthetic=args.approve_synthetic_file)
            replacement = LocalFixture(dataset, Grant(
                "offline-artist", "synthetic-score", dataset.source.id, 1, 1000,
                frozenset({"preview", "derive", "save"}),
            ))
        render(recipe, args.output, args.binary, replacement=replacement, block=args.block)
    except InputError as error:
        parser.exit(2, f"{error}\n")
    except OSError:
        parser.exit(2, "performance_output_refused\n")


if __name__ == "__main__":
    main()
