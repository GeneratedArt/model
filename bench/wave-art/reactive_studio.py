"""Generate an original offline sound field and a visual study on the same integer clock."""

import argparse
from dataclasses import asdict, dataclass
import hashlib
import json
import math
from pathlib import Path
import resource
import subprocess
import sys
import tempfile
import time

from inspect_media import verify_movie
from numerical import decode, inspect
from studio import HEIGHT, WIDTH, _line, movie_frame, pathdata
from waves import Clock, Refusal, Study, adaptive, contrast_report, lissajous

ROOT = Path(__file__).resolve().parents[2]
PROBES = (183, 277, 368, 667)
WINDOW = 1024


@dataclass(frozen=True)
class Controls:
    x: int = 2
    y: int = 3
    phase_per_mille: int = 137
    seed: int = 12143
    outside_gain_per_mille: int = 185
    wet_per_mille: int = 780

    def __post_init__(self):
        checks = (
            (self.x, 1, 8),
            (self.y, 1, 8),
            (self.phase_per_mille, -1000, 1000),
            (self.seed, 0, 2**32 - 1),
            (self.outside_gain_per_mille, 0, 1000),
            (self.wet_per_mille, 0, 1000),
        )
        if any(type(n) is not int or not low <= n <= high for n, low, high in checks):
            raise Refusal("study_control_range")

    def point(self, t):
        return lissajous(t, self.x, self.y, self.phase_per_mille / 1000)


def make_graph(rate, controls):
    if rate not in {44100, 48000}:
        raise Refusal("sample_rate")
    frames = 4 * rate
    # Amplitude allocation and position derive from the same analytic curve; no camera or sensor data.
    phase = controls.phase_per_mille / 1000
    voices = (
        f"voice 1 0 {frames} {rate // 10} {rate // 7} 210 {phase} 0 0.12 fm 29 18 1:0.73 2:0.16",
        f"voice 2 0 {frames} {rate // 10} {rate // 8} 277 0.13 -0.58 0.13 am 31 0.70 1:0.76 2:0.14",
        f"voice 3 0 {frames} {rate // 8} {rate // 6} 184 0.24 0.47 0.08 grains {rate // 18} 34 1:0.64 2:0.2",
        f"voice 4 0 {frames} {rate // 8} {rate // 6} 334 0 0.11 0.14 resonator 0.987 1:0.7 2:0.25",
    )
    mapped = []
    records = [
        "art-audio/graph-v1",
        f"clock {rate} {frames} stereo {controls.seed}",
        f"spectrum 1024 160 1450 115 {controls.outside_gain_per_mille / 1000} {controls.wet_per_mille / 1000}",
        *voices,
    ]
    for s in range(rate // 9, frames - rate // 8, rate // 9):
        x, y = controls.point(s / rate)
        hz, gain, azimuth = (
            round(210 + 54 * y + 16 * x, 6),
            round(0.074 + 0.066 * abs(y), 6),
            round(74 * x, 6),
        )
        ramp = rate // 12
        mapped.append(
            {
                "sample": s,
                "point": [x, y],
                "frequencyHz": hz,
                "gain": gain,
                "azimuth": azimuth,
                "ramp": ramp,
            }
        )
        records.extend(
            (
                f"cue {s} 1 frequency {hz} {ramp}",
                f"cue {s} 1 gain {gain} {ramp}",
                f"cue {s} 1 azimuth {azimuth} {ramp}",
            )
        )
    return "\n".join(records) + "\n", mapped


def analyze(samples, rate, channels):
    """Causal, fixed sample-clock features. Frame rate is absent from this interface."""
    if (
        rate not in {44100, 48000}
        or channels not in {1, 2}
        or not 1 <= len(samples) <= rate * channels * 12
        or len(samples) % channels
    ):
        raise Refusal("feature_budget")
    hop = rate // 80
    weights = tuple(0.5 - 0.5 * math.cos(math.tau * i / WINDOW) for i in range(WINDOW))
    scale = 2 / math.fsum(weights) / 32767
    probes = tuple(
        (
            tuple(
                w * math.cos(math.tau * hz * i / rate) for i, w in enumerate(weights)
            ),
            tuple(
                w * math.sin(math.tau * hz * i / rate) for i, w in enumerate(weights)
            ),
        )
        for hz in PROBES
    )
    result = []
    for end in range(0, len(samples) // channels, hop):
        start = max(0, end - WINDOW)
        interleaved = samples[start * channels : end * channels]
        amplitude = (
            math.sqrt(math.fsum(x * x for x in interleaved) / (WINDOW * channels))
            / 32767
        )
        mono = [0.0] * (WINDOW - (end - start))
        if channels == 1:
            mono.extend(interleaved)
        else:
            mono.extend(
                (a + b) / 2
                for a, b in zip(interleaved[::2], interleaved[1::2], strict=True)
            )
        bands = [
            scale
            * math.hypot(
                math.fsum(x * a for x, a in zip(mono, cosine, strict=True)),
                math.fsum(x * b for x, b in zip(mono, sine, strict=True)),
            )
            for cosine, sine in probes
        ]
        result.append({"sample": end, "envelope": amplitude, "bands": bands})
    return {
        "version": 1,
        "evidenceClass": "synthetic",
        "sampleRate": rate,
        "frames": len(samples) // channels,
        "hopSamples": hop,
        "windowSamples": WINDOW,
        "frequenciesHz": PROBES,
        "points": result,
    }


def at_sample(features, sample):
    if type(sample) is not int or sample < 0:
        raise Refusal("feature_sample")
    return features["points"][
        min(len(features["points"]) - 1, sample // features["hopSamples"])
    ]


def still(controls, features):
    curve = adaptive(
        controls.point,
        1 / math.gcd(controls.x, controls.y),
        max(controls.x, controls.y),
    )
    path = pathdata(curve, lambda p: (181 + 115 * p[0], 158 - 106 * p[1]))
    canvas = [
        '<svg xmlns="http://www.w3.org/2000/svg" width="724" height="385" viewBox="0 0 724 385">',
        '<title>Harmonic Cartography</title><rect width="100%" height="100%" fill="#111d28"/>',
        '<text x="30" y="34" fill="#dbece8" font-size="16">Harmonic Cartography</text>',
        f'<path d="{path}" fill="none" stroke="#77bdc4" stroke-width="1.8"/>',
        '<text x="64" y="290" fill="#dbece8">Position drives azimuth and gain</text>',
        '<text x="398" y="54" fill="#dbece8">Measured band amplitudes</text>',
    ]
    for i, color in enumerate(("#c0de9f", "#ffae91", "#64c4c9", "#d0b1e6")):
        trace = pathdata(
            [(v["sample"], v["bands"][i]) for v in features["points"]],
            lambda p: (
                389 + 292 * p[0] / (4 * features["sampleRate"]),
                119 + 59 * i - 150 * p[1],
            ),
        )
        canvas.extend(
            (
                f'<text x="400" y="{96 + 59 * i}" fill="{color}" font-size="12">{PROBES[i]} Hz</text>',
                f'<path d="{trace}" fill="none" stroke="{color}" stroke-width="1.4"/>',
            )
        )
    canvas.append("</svg>\n")
    return "".join(canvas)


def motion(directory, clock, frames, controls, features, cue):
    study = Study(
        clock,
        controls.x,
        controls.y,
        controls.y,
        controls.phase_per_mille,
        985,
        cue,
        clock.rate // 12,
    )
    total = clock.frames_for(frames)
    if total * WIDTH * HEIGHT * 3 > 110_000_000:
        raise Refusal("movie_budget")
    readings = []
    with tempfile.TemporaryDirectory(dir=directory) as tmp:
        raw = Path(tmp) / "projection.rgb"
        with raw.open("wb") as file:
            for i in range(total):
                s = clock.sample(i)
                levels = at_sample(features, s)
                image, _ = movie_frame(
                    study, s, frames, 1, min(0.35, 2 * levels["envelope"])
                )
                for y, (band, color) in enumerate(
                    zip(
                        levels["bands"],
                        (
                            (142, 175, 120),
                            (180, 118, 94),
                            (98, 167, 162),
                            (151, 129, 188),
                        ),
                        strict=True,
                    )
                ):
                    length = round(60 * min(1.0, band * 7))
                    _line(
                        image, 250, 10 + y * 4, 250 + length, 10 + y * 4, bytes(color)
                    )
                readings.append(sum(image) / (len(image) * 255))
                file.write(image)
        subprocess.run(
            [
                "ffmpeg",
                "-v",
                "error",
                "-nostdin",
                "-n",
                "-f",
                "rawvideo",
                "-pixel_format",
                "rgb24",
                "-video_size",
                f"{WIDTH}x{HEIGHT}",
                "-framerate",
                f"{clock.numerator}/{clock.denominator}",
                "-i",
                str(raw),
                "-i",
                str(directory / "cartography.wav"),
                "-map",
                "0:v:0",
                "-map",
                "1:a:0",
                "-c:v",
                "libx264",
                "-threads",
                "1",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "pcm_s16le",
                "-video_track_timescale",
                str(clock.numerator),
                str(directory / "cartography.mov"),
            ],
            check=True,
            capture_output=True,
            timeout=90,
        )
    return {
        "verification": verify_movie(
            directory / "cartography.mov",
            directory / "cartography.wav",
            clock,
            frames,
            cue,
            1,
            geometry_ramp=False,
        ),
        "contrast": contrast_report(readings, clock),
        "flashAssessment": "independent-review-required",
    }


def digest(path):
    with path.open("rb") as stream:
        return "sha256:" + hashlib.file_digest(stream, "sha256").hexdigest()


def run(output, controls, clock, block, sound, movie):
    started = time.perf_counter()
    graph, mapping = make_graph(clock.rate, controls)
    output.mkdir()
    (output / "editable-graph.txt").write_text(graph, encoding="utf-8")
    measured = subprocess.run(
        [
            "cargo",
            "run",
            "--quiet",
            "--release",
            "--locked",
            "--offline",
            "--manifest-path",
            str(ROOT / "native/rust/art-audio/Cargo.toml"),
            "--",
            "--graph",
            str(output / "editable-graph.txt"),
            str(output / "cartography.wav"),
            str(block),
            "synthesize" if sound else "mute",
        ],
        cwd=ROOT,
        timeout=90,
        check=True,
        capture_output=True,
        text=True,
    )
    native = json.loads(measured.stdout)
    rate, channels, frames, samples = decode(output / "cartography.wav")
    if (native["sampleRate"], native["channels"], native["frames"], native["mute"]) != (
        rate,
        channels,
        frames,
        not sound,
    ):
        raise Refusal("pcm_report_mismatch")
    features = analyze(samples, rate, channels)
    (output / "sound-features.json").write_text(
        json.dumps(features, indent=2, allow_nan=False) + "\n", encoding="utf-8"
    )
    (output / "cartography.svg").write_text(still(controls, features), encoding="utf-8")
    visual = {"fps": [clock.numerator, clock.denominator], "kind": "static"}
    if movie:
        visual.update(
            kind="offline-motion",
            **motion(output, clock, frames, controls, features, mapping[0]["sample"]),
        )
    revision = subprocess.run(
        ["git", "rev-parse", "HEAD"], cwd=ROOT, capture_output=True, text=True
    )
    file_digests = {path.name: digest(path) for path in sorted(output.iterdir())}
    report = {
        "version": 1,
        "evidenceClass": "synthetic",
        "revision": revision.stdout.strip() if revision.returncode == 0 else None,
        "controls": asdict(controls),
        "native": native,
        "decoded": inspect(output / "cartography.wav"),
        "visualToSound": mapping,
        "soundToVisual": {
            "kind": "causal-held-band-analysis",
            "hop": features["hopSamples"],
        },
        "view": visual,
        "digests": file_digests,
        "elapsedSeconds": time.perf_counter() - started,
        "captions": [
            {"sample": 0, "caption": "Trace position controls the resonant field"},
            {
                "sample": mapping[0]["sample"],
                "caption": "First spatial and frequency ramp",
            },
        ],
        "pythonPeakRssBytes": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        * (1 if sys.platform == "darwin" else 1024),
        "childPeakRssBytes": resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss
        * (1 if sys.platform == "darwin" else 1024),
    }
    (output / "study.json").write_text(
        json.dumps(report, indent=2, allow_nan=False) + "\n", encoding="utf-8"
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--ratio", nargs=2, type=int, default=(2, 3))
    parser.add_argument("--phase", type=int, default=137)
    parser.add_argument("--seed", type=int, default=12143)
    parser.add_argument("--outside-gain", type=int, default=185)
    parser.add_argument("--wet", type=int, default=780)
    parser.add_argument("--rate", type=int, default=48000)
    parser.add_argument("--fps", nargs=2, type=int, default=(30000, 1001))
    parser.add_argument("--block", type=int, default=509)
    parser.add_argument(
        "--sound",
        action="store_true",
        help="Render audible original PCM to a file only",
    )
    parser.add_argument("--movie", action="store_true")
    args = parser.parse_args()
    try:
        if not 1 <= args.block <= 4096:
            raise Refusal("block_budget")
        run(
            args.output.resolve(),
            Controls(*args.ratio, args.phase, args.seed, args.outside_gain, args.wet),
            Clock(args.rate, *args.fps),
            args.block,
            args.sound,
            args.movie,
        )
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        parser.exit(
            2, f"{error if isinstance(error, Refusal) else 'reactive_export_refused'}\n"
        )
