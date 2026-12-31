"""Offline catalogue and original source-to-art preview, with an explicit optional save."""

import argparse
from dataclasses import asdict
import json
from pathlib import Path

from bootstrap import connect

connect()

from art_inputs import InputError
from bioart import Grant
from picker import DOMAINS, Picker, built_in, demo_graph, describe, load_local
from sonify import write_cues
from gallery import artwork, spectrogram


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--catalogue", action="store_true")
    parser.add_argument("--domain", default="biosignal", choices=DOMAINS)
    parser.add_argument("--fixture", default="breathing")
    parser.add_argument(
        "--directory", type=Path, help="Local approved fixture directory."
    )
    parser.add_argument("--filename", help="Fixture file name within --directory.")
    parser.add_argument("--approve-synthetic-file", action="store_true")
    parser.add_argument("--channel", type=int, default=0)
    parser.add_argument("--range", nargs=2, type=float, default=[0, 1], dest="limits")
    parser.add_argument("--muted", action="store_true")
    parser.add_argument(
        "--spectrum",
        action="store_true",
        help="Render the source channel as a time-frequency SVG.",
    )
    parser.add_argument("--static", action="store_true")
    parser.add_argument(
        "--output",
        type=Path,
        help="New SVG file. Stdout carries only the derived control score.",
    )
    parser.add_argument(
        "--sound-output", type=Path, help="New WAV of derived fixture cues."
    )
    parser.add_argument(
        "--time-scale", nargs=2, type=int, default=[1, 1], metavar=("NUM", "DEN")
    )
    opts = parser.parse_args()
    if opts.muted and opts.sound_output:
        parser.error("--muted excludes --sound-output")
    if opts.catalogue:
        print(
            json.dumps(
                {
                    "adapters": describe(),
                    "fixtures": {k: list(v()) for k, v in DOMAINS.items()},
                }
            )
        )
        return 0
    picker = Picker("fixture-account")
    try:
        data = built_in(opts.domain, opts.fixture)
        if opts.filename is not None:
            if opts.directory is None:
                parser.error("--filename requires --directory")
            metadata = None
            if not opts.filename.endswith(".jsonl"):
                template = DOMAINS[opts.domain]()[opts.fixture]
                metadata = {k: v for k, v in template.items() if k != "data"}
            data = load_local(
                opts.directory,
                opts.filename,
                approved_synthetic=opts.approve_synthetic_file,
                metadata=metadata,
            )
        grant = Grant(
            "fixture-account",
            "local-study",
            data.source.id,
            1,
            1000,
            frozenset(
                {"preview", "derive", "save"}
                if opts.output or opts.sound_output
                else {"preview", "derive"}
            ),
        )
        picker.select(data, grant, "local-study", 0)
        legend, controls = picker.preview(
            opts.channel,
            demo_graph(*opts.limits),
            0,
            muted=opts.muted,
            static=opts.static,
        )
        sound = None
        if opts.output or opts.sound_output:
            picker.allow_export("save", 0)
        # Build the bounded WAV before saving artifacts.
        if opts.sound_output:
            from io import BytesIO

            wav = BytesIO()
            sound = write_cues(
                wav,
                controls["resonance"],
                scale_num=opts.time_scale[0],
                scale_den=opts.time_scale[1],
            )
            with opts.sound_output.open("xb") as file:
                file.write(wav.getvalue())
        if opts.output:
            picture = (
                spectrogram(data, opts.channel)
                if opts.spectrum
                else artwork(data, opts.channel, opts.limits, controls["mark-height"])
            )
            with opts.output.open("x", encoding="utf-8") as file:
                file.write(picture)
        print(
            json.dumps(
                {
                    "source": picker.inspect(0),
                    "legend": legend,
                    "sound": sound,
                    "controls": {
                        k: [asdict(point) for point in v] for k, v in controls.items()
                    },
                },
                allow_nan=False,
                separators=(",", ":"),
            )
        )
        return 0
    except InputError as error:
        parser.exit(2, f"{error}\n")
    except OSError:
        parser.exit(2, "output_refused\n")
    finally:
        picker.forget()


if __name__ == "__main__":
    raise SystemExit(main())
