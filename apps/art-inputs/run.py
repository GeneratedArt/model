"""Offline catalogue and original source-to-art preview, with an explicit optional save."""

import argparse
from dataclasses import asdict
import json
from pathlib import Path

from bootstrap import connect

connect()

from art_inputs import InputError
from bioart import Grant
from picker import DOMAINS, SELF_DESCRIBING, Picker, built_in, demo_graph, describe, load_local
from sonify import write_cues
from gallery import artwork, radial_recurrence, spectral_frames, spectrogram
from signal_views import spectral_cues
from art_mapping import Point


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
    parser.add_argument("--bind", action="append", default=[], metavar="CONTROL=CHANNEL",
                        help="Override the zero-based channel for a specific control.")
    parser.add_argument("--range", nargs=2, type=float, default=[0, 1], dest="limits")
    parser.add_argument("--muted", action="store_true")
    parser.add_argument(
        "--spectrum",
        action="store_true",
        help="Render the source channel as a time-frequency SVG.",
    )
    parser.add_argument("--static", action="store_true")
    parser.add_argument("--recurrence", type=float, metavar="THRESHOLD", help="Render a radial recurrence SVG.")
    parser.add_argument("--spectral-octaves", type=int, help="Map STFT peaks into original sound cues with an explicit octave shift.")
    parser.add_argument("--spectral-ceiling", type=float, help="Fixed display power ceiling for edit-local spectral views.")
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
    if opts.recurrence is not None and opts.spectrum:
        parser.error("--recurrence excludes --spectrum")
    if opts.spectral_octaves is not None and (not opts.sound_output or not opts.spectrum):
        parser.error("--spectral-octaves requires --spectrum and --sound-output")
    if opts.spectral_ceiling is not None and not opts.spectrum:
        parser.error("--spectral-ceiling requires --spectrum")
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
            if opts.filename.rsplit(".", 1)[-1] not in SELF_DESCRIBING:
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
        graph = demo_graph(*opts.limits)
        bindings = None
        if opts.bind:
            bindings = {control.key: opts.channel for control in graph}
            assigned = set()
            for spec in opts.bind:
                key, _, ordinal = spec.partition("=")
                if key not in bindings or key in assigned or not ordinal.isascii() or not ordinal.isdecimal() or len(ordinal) > 2:
                    raise InputError("invalid_control_binding")
                bindings[key] = int(ordinal)
                assigned.add(key)
        legend, controls = picker.preview(
            opts.channel,
            graph,
            0,
            muted=opts.muted,
            static=opts.static,
            bindings=bindings,
        )
        sound = None
        spectrum = spectral_frames(data, opts.channel) if opts.spectrum else None
        analysis_cues = None if opts.spectral_octaves is None else tuple(
            spectral_cues(spectrum, opts.spectral_octaves)
        )
        if opts.output or opts.sound_output:
            picker.allow_export("save", 0)
        picture = None
        if opts.output:
            picture = (
                spectrogram(spectrum, ceiling=opts.spectral_ceiling)
                if opts.spectrum
                else radial_recurrence(data, opts.channel, opts.recurrence)
                if opts.recurrence is not None
                else artwork(data, controls["mark-height"],
                             static=opts.static, use_mapping=bindings is not None)
            )
        # Build the bounded WAV before saving artifacts.
        if opts.sound_output:
            from io import BytesIO

            wav = BytesIO()
            sound_points = controls["resonance"] if analysis_cues is None else tuple(
                Point(cue.available_us, cue.mapped_hz, cue.status, (index,), None)
                for index, cue in enumerate(analysis_cues)
            )
            sound = write_cues(
                wav,
                sound_points,
                scale_num=opts.time_scale[0],
                scale_den=opts.time_scale[1],
            )
            sound["timeOriginUs"] = sound_points[0].at_us
            with opts.sound_output.open("xb") as file:
                file.write(wav.getvalue())
        if picture is not None:
            with opts.output.open("x", encoding="utf-8") as file:
                file.write(picture)
        print(
            json.dumps(
                {
                    "source": picker.inspect(0),
                    "legend": legend,
                    "sound": sound,
                    "spectralCues": None if analysis_cues is None else {
                        "octaves": opts.spectral_octaves,
                        "cues": [asdict(cue) for cue in analysis_cues],
                    },
                    "visualTrace": {"basis": "spectral-window", "globalScale": opts.spectral_ceiling is None, "ceiling": opts.spectral_ceiling, "channel": opts.channel + 1} if opts.spectrum else None,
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
