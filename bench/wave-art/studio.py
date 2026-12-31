"""Render an original offline wave study. Sound is opt-in and stays in the output file."""

import argparse
import json
import math
from pathlib import Path
import subprocess
import tempfile

from numerical import decode, inspect, spectral
from inspect_media import verify_movie
from waves import (
    Clock,
    Refusal,
    Study,
    adaptive,
    contrast_report,
    harmonograph,
    interference,
    lissajous,
    nodal_segments,
    standing,
)

ROOT = Path(__file__).resolve().parents[2]
WIDTH, HEIGHT = 400, 240


def pathdata(points, project):
    return " ".join(
        ("M" if i == 0 else "L") + f"{x:.2f} {y:.2f}"
        for i, (x, y) in enumerate(map(project, points))
    )


def svg(study, accent):
    p = study.phase_per_mille / 1000
    period = 1 / math.gcd(study.x, study.y)
    curve = adaptive(
        lambda t: lissajous(t, study.x, study.y, p), period, max(study.x, study.y)
    )
    damped = adaptive(
        lambda t: harmonograph(
            t, study.x, study.y, p, 2 * (1 - study.damping_per_mille / 1000)
        ),
        1.5,
        max(study.x, study.y),
    )
    signed = lambda x, y: 0.5 * standing(study.x, study.y, x, y) + 0.5 * standing(
        study.y, study.x, x, y
    )
    nodes = nodal_segments(signed)
    colors = ("#9ad9c7", "#e6a483") if accent == "warm" else ("#9ad9c7", "#b4a9eb")
    part = [
        f'<svg xmlns="http://www.w3.org/2000/svg" width="840" height="460" viewBox="0 0 840 460">'
        '<rect width="840" height="460" fill="#121d25"/>'
        '<g fill="#e1ebe8" font-family="system-ui,sans-serif">'
        '<text x="34" y="46" font-size="26">A rectangle listening to itself</text>'
        '<text x="35" y="74" font-size="13" fill="#a5b8b8">Original analytic wave study · editable ratios and phase</text>'
        '<text x="35" y="120" font-size="12">Lissajous and harmonograph</text>'
        '<text x="364" y="120" font-size="12">Fixed-edge nodal field</text>'
        '<text x="662" y="120" font-size="12">Moiré</text></g>'
    ]
    for x, y, w, h in [(35, 134, 300, 256), (364, 134, 268, 256), (662, 134, 144, 256)]:
        part.append(
            f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="7" fill="#1a2934" stroke="#3a5261"/>'
        )
    for points, color in [(damped, colors[1]), (curve, colors[0])]:
        path = pathdata(points, lambda p: (185 + 126 * p[0], 262 - 107 * p[1]))
        part.append(
            f'<path d="{path}" fill="none" stroke="{color}" stroke-width="1.25" opacity=".8"/>'
        )
    for y in range(32):
        for x in range(32):
            a = signed((x + 0.5) / 32, (y + 0.5) / 32)
            color = colors[0] if a >= 0 else colors[1]
            part.append(
                f'<rect x="{373 + 7.82 * x:.2f}" y="{145 + 7.23 * y:.2f}" width="7.84" height="7.25" fill="{color}" opacity="{abs(a) * 0.58:.3f}"/>'
            )
    for a, b in nodes:
        path = pathdata([a, b], lambda p: (373 + 250 * p[0], 145 + 231 * p[1]))
        part.append(f'<path d="{path}" stroke="#e4ede8" stroke-width="1.2"/>')
    for y in range(48):
        for x in range(24):
            value, _ = interference((x + 0.5) / 24, (y + 0.5) / 48, 24, 48, p)
            color = colors[0] if value >= 0 else colors[1]
            part.append(
                f'<rect x="{670 + 5.33 * x:.2f}" y="{145 + 4.82 * y:.2f}" width="5.35" height="4.84" fill="{color}" opacity="{abs(value) * 0.74:.3f}"/>'
            )
    part.append(
        f'<text x="35" y="428" fill="#a5b8b8" font-family="system-ui,sans-serif" font-size="12">'
        f"{study.x}:{study.y} ratio · {period:.3f} s common visual period · Chladni-inspired model</text></svg>\n"
    )
    return "".join(part)


def _line(image, x, y, u, v, color):
    dx, dy = abs(u - x), -abs(v - y)
    sx, sy = (1 if x < u else -1), (1 if y < v else -1)
    error = dx + dy
    while True:
        if 0 <= x < WIDTH and 0 <= y < HEIGHT:
            i = 3 * (y * WIDTH + x)
            image[i : i + 3] = color
        if x == u and y == v:
            return
        twice = 2 * error
        if twice >= dy:
            error += dy
            x += sx
        if twice <= dx:
            error += dx
            y += sy


def movie_frame(study, sample, total, slow, envelope_light=0.0):
    image = bytearray(bytes((18, 29, 37)) * WIDTH * HEIGHT)
    mapped = sample // slow
    a, b = study.phase(mapped)
    blend = max(0.0, min(1.0, (mapped - study.cue) / study.ramp))
    horizontal = 0.5 * math.cos(math.tau * a)
    vertical = 0.5 * math.cos(math.tau * b)
    for v in range(60):
        for u in range(60):
            x, y = (u + 0.5) / 60, (v + 0.5) / 60
            before = horizontal * standing(
                study.x, study.y, x, y
            ) + vertical * standing(study.y, study.x, x, y)
            after = horizontal * standing(
                study.x, study.target_y, x, y
            ) + vertical * standing(study.target_y, study.x, x, y)
            q = before + (after - before) * blend
            color = (
                31 + int(74 * abs(q)),
                52 + int(118 * max(0, q)),
                62 + int(84 * max(0, -q)),
            )
            for yy in (27 + 3 * v, 28 + 3 * v, 29 + 3 * v):
                offset = 3 * (yy * WIDTH + 209 + u * 3)
                image[offset : offset + 9] = bytes(color) * 3
    points = []
    for offset in range(400, -1, -1):
        at = max(0, mapped - offset * 130)
        x, y = study.gesture(at, True)
        points.append((106 + round(84 * x), 118 - round(84 * y)))
    for i, ((x, y), (u, v)) in enumerate(zip(points, points[1:])):
        color = bytes((83 + i // 8, 96 + i // 3, 111 + i // 5))
        _line(image, x, y, u, v, color)
    for x, y, u, v in [
        (11, 27, 198, 27),
        (11, 207, 198, 207),
        (209, 27, 389, 27),
        (209, 207, 389, 207),
        (15, 222, 384, 222),
    ]:
        _line(image, x, y, u, v, bytes((103, 131, 140)))
    cue = 15 + round(369 * study.cue / total)
    at = 15 + round(369 * sample / total)
    _line(image, cue, 216, cue, 228, bytes((229, 164, 108)))
    _line(image, at, 218, at, 226, bytes((223, 239, 222)))
    glow = min(1.0, max(0.0, envelope_light))
    beacon = bytes(
        (105 + round(126 * glow), 111 + round(92 * glow), 100 + round(74 * glow))
    )
    for y in range(12, 18):
        _line(image, 12, y, 52, y, beacon)
    # Average byte-level summary of the raster, not an accessibility certification.
    luminance = sum(image) / len(image) / 255
    return image, luminance


def movie(directory, study, frames, slow):
    clock = study.clock
    display_count = clock.frames_for(frames)
    if display_count * WIDTH * HEIGHT * 3 > 110_000_000:
        raise Refusal("movie_budget")
    levels = []
    _, channels, _, samples = decode(directory / "study.wav")
    with tempfile.TemporaryDirectory(dir=directory) as tmp:
        raw = Path(tmp) / "source.rgb"
        with raw.open("wb") as file:
            for index in range(display_count):
                at, until = clock.sample(index), min(frames, clock.sample(index + 1))
                audio = samples[at * channels : until * channels]
                rms = math.sqrt(sum(v * v for v in audio) / max(1, len(audio))) / 32767
                frame, level = movie_frame(study, at, frames, slow, 4 * rms)
                file.write(frame)
                levels.append(level)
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
                str(directory / "study.wav"),
                "-map",
                "0:v:0",
                "-map",
                "1:a:0",
                "-c:v",
                "libx264",
                "-preset",
                "fast",
                "-pix_fmt",
                "yuv420p",
                "-c:a",
                "pcm_s16le",
                "-video_track_timescale",
                str(clock.numerator),
                str(directory / "study.mov"),
            ],
            check=True,
            timeout=90,
            capture_output=True,
        )
    return display_count, contrast_report(levels, clock)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output_directory", type=Path)
    parser.add_argument(
        "--ratio", type=int, nargs=3, metavar=("X", "Y", "TARGET_Y"), default=(2, 3, 4)
    )
    parser.add_argument("--phase", type=int, default=125)
    parser.add_argument("--damping", type=int, default=985)
    parser.add_argument("--rate", type=int, default=48_000)
    parser.add_argument("--block", type=int, default=512)
    parser.add_argument("--fps", type=int, nargs=2, default=(30_000, 1001))
    parser.add_argument("--accent", choices=("warm", "cool"), default="warm")
    parser.add_argument(
        "--enable-sound",
        action="store_true",
        help="Render WAV samples without playing them.",
    )
    parser.add_argument(
        "--movie",
        action="store_true",
        help="Opt into moving frames with the local PCM track.",
    )
    parser.add_argument("--slow-visual", type=int, choices=(1, 2, 4), default=1)
    opts = parser.parse_args()
    clock = Clock(opts.rate, *opts.fps)
    directory = opts.output_directory.resolve()
    try:
        # Validate before saving anything and create a fresh output directory.
        Study(
            clock, *opts.ratio, opts.phase, opts.damping, opts.rate * 2, opts.rate // 4
        )
        directory.mkdir()
        result = subprocess.run(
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
                str(directory / "study.wav"),
                str(opts.rate),
                str(opts.block),
                *map(str, opts.ratio),
                str(opts.phase),
                str(opts.damping),
                "synthesize" if opts.enable_sound else "mute",
            ],
            cwd=ROOT,
            check=True,
            timeout=90,
            capture_output=True,
            text=True,
        )
        report = json.loads(result.stdout)
        study = Study.from_report(report, clock)
        evidence = inspect(directory / "study.wav")
        if (
            evidence["frames"] != report["frames"]
            or evidence["sampleRate"] != opts.rate
        ):
            raise Refusal("pcm_report_mismatch")
        (directory / "study.svg").write_text(svg(study, opts.accent), encoding="utf-8")
        view = {
            "fps": [clock.numerator, clock.denominator],
            "mode": "static",
            "slowVisualFactor": opts.slow_visual,
            "contrast": {"status": "static"},
        }
        if opts.movie:
            display_count, contrast = movie(
                directory, study, report["frames"], opts.slow_visual
            )
            verified = verify_movie(
                directory / "study.mov",
                directory / "study.wav",
                clock,
                report["frames"],
                study.cue,
                opts.slow_visual,
            )
            view.update(
                mode="offline-motion",
                displayFrameCount=display_count,
                contrast=contrast,
                verification=verified,
            )
        # Compare an early stationary window with the independent direct coefficient.
        rate, layout, _, samples = decode(directory / "study.wav")
        window = samples[rate // 2 * layout : rate * layout]
        observations = {
            "leftX": spectral(window[0::layout], report["baseHz"] * study.x, rate),
            "rightY": spectral(window[1::layout], report["baseHz"] * study.y, rate),
        }
        receipt = {
            **report,
            "durationSeconds": report["frames"] / opts.rate,
            "pcm": evidence,
            "spectralBands": observations,
            "view": view,
            "captions": [
                {"sample": 0, "caption": "Static or moving ratio study"},
                {
                    "sample": study.cue,
                    "caption": "Y ratio and stereo position begin their ramp",
                },
            ],
        }
        (directory / "cue-manifest.json").write_text(
            json.dumps(receipt, sort_keys=True, indent=2) + "\n", encoding="utf-8"
        )
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        parser.exit(
            2, f"{error if isinstance(error, Refusal) else 'offline_render_refused'}\n"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
