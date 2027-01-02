"""Run a bounded, preselected study using the existing mathematical references."""

from dataclasses import replace
import cmath
import json
import math
from pathlib import Path
import resource
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
import render_art_studies as art
from art_support import bounded, integer

QUANTUM = Path(__file__).resolve().parents[3] / "research" / "quantum-art" / "src"

STUDIES = {
    "julia-orbit": (art.orbit_plate, {"zoom", "trap_x", "relief"}),
    "quaternion-fractal": (art.quaternion_plates, {"slice_phase", "relief"}),
    "recursive-lantern": (art.ornaments, {"mosaic_scale"}),
    "flame-exposure": (art.exposure_plates, {"crop", "exposure"}),
    "attractor-ribbon": (art.trajectories, {"ribbon_width", "camera"}),
    "nonperiodic-floors": (art.ornaments, {"window_drift", "mosaic_scale"}),
    "reaction-pigment": (art.pigment_atlas, {"frame", "feed"}),
}


def run(folder, request):
    if type(request) is not dict or set(request) != {"version", "method", "seed", "values", "palette"}:
        raise ValueError("invalid_planned_study")
    integer(request["version"], 1, 1, "invalid_planned_study")
    seed = integer(request["seed"], 0, 0xFFFFFFFF, "study_seed")
    method, values = request["method"], request["values"]
    palette = request["palette"]
    if palette is not None and (
        type(palette) is not list or len(palette) != 5 or any(
            type(stop) is not list or len(stop) != 3 or any(
                type(byte) is not int or not 0 <= byte <= 255 for byte in stop
            ) for stop in palette
        )
    ):
        raise ValueError("invalid_planned_palette")
    started = time.perf_counter()
    if type(values) is not dict or type(method) is not str:
        raise ValueError("invalid_study_controls")
    if method == "quantum-walk":
        if palette is not None or set(values) != {"coin_angle", "coin_phase"}:
            raise ValueError("invalid_study_controls")
        angle = bounded(values["coin_angle"], 0, math.pi / 2, "invalid_coin_angle")
        phase = bounded(values["coin_phase"], -math.pi, math.pi, "invalid_coin_phase")
        sys.path.insert(0, str(QUANTUM))
        from study import render
        from walk import Walk

        initial = (complex(math.sqrt(0.67)), cmath.rect(math.sqrt(0.33), 0.6))
        render(folder, Walk(26, 26, angle, phase, initial), 4096, seed)
        raw = json.loads((folder / "walk.json").read_text(encoding="utf-8"))
        # Timing and host metadata are reported separately from the replayable state.
        report = {key: value for key, value in raw.items()
                  if key not in {"elapsedSeconds", "peakRssBytes", "platform", "revision"}}
        art.write_json(folder / "walk.json", report)
    else:
        if method not in STUDIES:
            raise ValueError("unknown_planned_study")
        renderer, controls = STUDIES[method]
        if set(values) != controls:
            raise ValueError("invalid_study_controls")
        recipe = replace(art.Recipe(), seed=seed, **values)
        folder.mkdir()
        stops = art.PALETTES[recipe.palette] if palette is None else palette
        report = (
            renderer(folder, recipe, stops, size=36)
            if method == "quaternion-fractal" else renderer(folder, recipe, stops)
        )
    return {
        "runtime": sys.version.split()[0],
        "elapsedMs": 1000 * (time.perf_counter() - started),
        "peakRssBytes": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
        * (1 if sys.platform == "darwin" else 1024),
        "report": report,
    }


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("expected_new_study_directory")
    payload = sys.stdin.buffer.read(8193)
    if len(payload) > 8192:
        raise SystemExit("planned_study_input_budget")
    print(json.dumps(run(Path(sys.argv[1]), json.loads(payload)), allow_nan=False))
