"""Render curated synthetic studies as editable SVG studies and optional stereo sound."""

import argparse
from dataclasses import replace
from io import BytesIO
import json
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "apps/art-inputs"))

from bootstrap import connect

connect()

from art_inputs import InputError, choice, decode, strict_json
from bioart import Grant, Session
from kinetic import kinetic_marks
from landscape import terrain
from portraits import portrait_sources
from presentation import access_portrait, coarse_portrait
from score_cards import abstract_marks
from study_render import Mark, Style, mark_plate, parse_style, write_sound
from weather_canvas import station


def prepared_portrait(name, now_us=0):
    profiles = portrait_sources()
    spec, bounds = profiles[choice(name, profiles, "portrait_profile")]
    dataset = decode(spec)
    session = Session("offline-preview")
    grant = Grant("offline-preview", "curated-portrait", dataset.source.id, 1, now_us + 1_000_000,
                  frozenset({"preview", "derive", "save"}))
    lineage = session.admit(dataset, grant, "curated-portrait", now_us)
    portrait = coarse_portrait(session, lineage, dataset, now_us, channel=0, bounds=bounds)
    return session, dataset, portrait


def portrait_marks(levels):
    return tuple(
        Mark((i + 1) / (len(levels) + 1), 0.62 if level is None else 0.72 - 0.16 * level,
             None if level is None else level / 3, 0, 0.12)
        for i, level in enumerate(levels)
    )


def study(domain, name, *, band=None, reverse=False, view="front", reduced_motion=False,
          lock_wind=False, mute_rain=False):
    if domain == "portrait":
        session, dataset, score = prepared_portrait(name)
        try:
            levels, info = access_portrait(session, score, "save", 0)
            return portrait_marks(levels), info
        finally:
            session.revoke(dataset.source.id)
    if domain == "atmosphere":
        data = station(name, lock_wind=lock_wind, mute_rain=mute_rain)
        return data.marks, {
            "timeBasis": "compressed-station-order", "maskedLight": data.masked_light,
            "gaugeResets": data.gauge_resets, "staleSlots": data.stale,
            "saturatedSlots": data.saturated, "delayedSlots": data.delayed,
        }
    if domain == "terrain":
        view = terrain(name, band, reverse=reverse)
        return view.marks, {
            "timeBasis": view.time_basis, "layer": view.layer, "maskedSlots": view.masked_cells,
            "scanOrder": list(view.slots), "peakFixtureUncertainty": view.peak_uncertainty,
        }
    if domain == "movement":
        return kinetic_marks(name, view=view, reduced_motion=reduced_motion), {
            "timeBasis": "presentation-slots", "view": view, "reducedMotion": reduced_motion,
        }
    if domain == "abstract":
        return abstract_marks(name), {"timeBasis": "layout-order-synthetic"}
    raise InputError("study_domain")


def read_style(path):
    if path is None:
        return Style()
    with Path(path).open("rb") as file:
        raw = file.read(2049)
    if not 1 <= len(raw) <= 2048:
        raise InputError("style_bytes")
    return parse_style(strict_json(raw))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("domain", choices=["portrait", "atmosphere", "terrain", "movement", "abstract"])
    parser.add_argument("fixture")
    parser.add_argument("output", type=Path, help="New folder for original synthetic artifacts")
    parser.add_argument("--style", type=Path, help="Bounded v1 style JSON")
    parser.add_argument("--sound", action="store_true", help="Enable offline stereo WAV synthesis")
    parser.add_argument("--band")
    parser.add_argument("--reverse", action="store_true")
    parser.add_argument("--view", choices=["front", "mirror", "side"], default="front")
    parser.add_argument("--reduced-motion", action="store_true")
    parser.add_argument("--lock-wind", action="store_true")
    parser.add_argument("--mute-rain", action="store_true")
    args = parser.parse_args()
    if args.domain != "terrain" and (args.band or args.reverse):
        parser.error("--band and --reverse require terrain")
    if args.domain != "atmosphere" and (args.lock_wind or args.mute_rain):
        parser.error("--lock-wind and --mute-rain require atmosphere")
    if args.domain != "movement" and (args.view != "front" or args.reduced_motion):
        parser.error("--view and --reduced-motion require movement")
    try:
        # Audio output requires the explicit invocation flag. A saved style cannot turn it on.
        style = replace(read_style(args.style), sound=args.sound)
        marks, lineage = study(
            args.domain, args.fixture, band=args.band, reverse=args.reverse, view=args.view,
            reduced_motion=args.reduced_motion, lock_wind=args.lock_wind, mute_rain=args.mute_rain,
        )
        image = mark_plate(marks, style)
        audio = BytesIO()
        sound = write_sound(audio, marks, style) if args.sound else None
        receipt = {
            "version": 1, "evidenceClass": "synthetic", "orderable": False,
            "domain": args.domain, "fixture": args.fixture, "slots": len(marks),
            "image": "plate.svg", "style": "style.json", "audio": sound, "study": lineage,
            "controls": {
                "band": args.band, "reverse": args.reverse, "view": args.view,
                "reducedMotion": args.reduced_motion, "lockWind": args.lock_wind,
                "muteRain": args.mute_rain,
            },
        }
        args.output.mkdir(mode=0o700, exist_ok=False)
        (args.output / "plate.svg").write_text(image, encoding="utf-8")
        saved_style = {
            "version": 1, "palette": style.palette, "stepMs": style.step_ms,
            "size": style.size, "ink": style.ink, "sound": style.sound,
        }
        (args.output / "style.json").write_text(json.dumps(saved_style, indent=2) + "\n",
                                              encoding="utf-8")
        if sound is not None:
            (args.output / "texture.wav").write_bytes(audio.getvalue())
        (args.output / "study.json").write_text(json.dumps(receipt, indent=2, allow_nan=False) + "\n",
                                              encoding="utf-8")
    except InputError as error:
        parser.exit(2, f"{error}\n")
    except OSError:
        parser.exit(2, "study_io_refused\n")


if __name__ == "__main__":
    main()
