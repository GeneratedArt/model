"""Render original mathematical art studies and replay their editable recipes offline."""

from dataclasses import asdict, dataclass, fields, replace
import argparse
import hashlib
import json
import math
from pathlib import Path
import platform
import resource
import subprocess
import sys
import time

from art_support import bounded, digest, integer, palette_raster, png, variation_report
from study_catalog import catalog
from ray_oracle import ray_oracle_report
from attractor_art import (
    Flame,
    FlameMap,
    density_identity,
    flame_density,
    flame_exposure,
    henon,
    lorenz,
    ribbon,
)
from fractal_space import ComplexSpec, Slice, ray_preview, tile
from living_patterns import (
    GrayScott,
    Grid,
    advect,
    brush,
    diagnostics,
    lenia_step,
    reaction,
    seed_pattern,
    spatial_frequency,
)
from nonperiodic_design import (
    ammann_beenker,
    arc_path,
    edge_counts,
    hyperbolic_disk,
    penrose,
    recursive_branches,
)

PALETTES = {
    "lagoon": (
        (12, 19, 34),
        (32, 63, 90),
        (42, 153, 152),
        (255, 195, 146),
        (254, 241, 212),
    ),
    "orchard": (
        (27, 16, 29),
        (88, 41, 82),
        (164, 77, 95),
        (218, 172, 92),
        (251, 238, 190),
    ),
}
FLAME_MAPS = (
    FlameMap((0.55, -0.14, 0.14, 0.55, -0.43, 0.18), 3, "linear"),
    FlameMap((0.66, -0.28, 0.28, 0.66, 0.42, 0.05), 4, "swirl"),
    FlameMap((0.53, 0.38, -0.4, 0.51, 0.02, -0.51), 2, "sinusoidal"),
)


@dataclass(frozen=True)
class Recipe:
    version: int = 1
    seed: int = 416
    palette: str = "lagoon"
    zoom: float = 1
    trap_x: float = 0.24
    slice_phase: float = 0
    relief: float = 0.7
    exposure: float = 1.25
    opacity: float = 0.93
    camera: float = 0.4
    ribbon_width: float = 0.8
    crop: float = 1
    window_drift: float = 0
    mosaic_scale: float = 0.9
    ornament: bool = True
    frame: int = 96
    feed: float = 0.0367

    def __post_init__(self):
        integer(self.version, 1, 1, "recipe_version")
        integer(self.seed, 0, 0xFFFFFFFF, "study_seed")
        integer(self.frame, 0, 144, "study_frame")
        if type(self.palette) is not str or self.palette not in PALETTES:
            raise ValueError("study_palette")
        if type(self.ornament) is not bool:
            raise ValueError("study_ornament")
        for value, low, high in (
            (self.zoom, 0.5, 800),
            (self.trap_x, -1, 1),
            (self.slice_phase, -math.tau, math.tau),
            (self.relief, 0, 1),
            (self.exposure, 0.1, 3),
            (self.opacity, 0, 1),
            (self.camera, -math.pi, math.pi),
            (self.ribbon_width, 0.1, 3),
            (self.crop, 0.65, 1.6),
            (self.window_drift, -0.35, 0.35),
            (self.mosaic_scale, 0.5, 1.2),
            (self.feed, 0.025, 0.06),
        ):
            bounded(value, low, high, "study_parameter")


def clamp(value):
    return min(1, max(0, value))


def color(stops, fraction):
    return "#" + palette_raster((clamp(fraction),), stops).hex()


def write_json(path, value):
    path.write_text(
        json.dumps(value, indent=2, allow_nan=False, sort_keys=True) + "\n",
        encoding="utf-8",
    )


def write_png(path, width, height, values, stops):
    path.write_bytes(png(width, height, palette_raster(values, stops)))


def svg(path, width, height, title, content):
    path.write_text(
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" viewBox="0 0 {width} {height}">\n'
        f"<title>{title}</title>\n" + "\n".join(content) + "\n</svg>\n",
        encoding="utf-8",
    )


def orbit_plate(folder, recipe, stops, cache=None):
    width, height = 270, 192
    spec = ComplexSpec(
        family="julia", constant=(-0.74, 0.12), cap=128, trap=(recipe.trap_x, 0.1, 0.35)
    )
    span = 3.25 / recipe.zoom
    field_key = {
        "version": 1,
        "size": (width, height),
        "span": span,
        "center": (0, 0),
        "spec": asdict(spec),
    }
    if cache is None:
        samples = tile(spec, width, height, (0, 0), span)
    else:
        if cache.stat().st_size > 20_000_000:
            raise ValueError("orbit_cache_size")
        stored = json.loads(cache.read_text(encoding="utf-8"))
        if not isinstance(stored, dict) or set(stored) != {*field_key, "samples"}:
            raise ValueError("orbit_cache_shape")
        samples = stored.pop("samples")
        if (
            digest(stored) != digest(field_key)
            or not isinstance(samples, list)
            or len(samples) != width * height
        ):
            raise ValueError("orbit_cache_recipe_mismatch")
    values = []
    for sample in samples:
        hit = sample["escape"]
        trap = math.exp(-30 * sample["trapDistance"])
        contour = (
            0
            if hit is None
            else 0.25 + 0.18 * math.cos(2.4 * math.log1p(hit["smooth"]))
        )
        distance = (
            0
            if hit is None or hit["distance"] is None
            else math.exp(-85 * hit["distance"])
        )
        values.append(
            clamp(0.06 + 0.37 * trap + contour + recipe.relief * 0.3 * distance)
        )
    write_png(folder / "tidal-orbits.png", width, height, values, stops)
    write_json(folder / "tidal-orbits.field.json", {**field_key, "samples": samples})
    return {
        "size": (width, height),
        "field": digest(samples),
        "escaping": sum(sample["escape"] is not None for sample in samples),
        "reusedCachedField": cache is not None,
    }


def quaternion_plates(folder, recipe, stops, size=72):
    integer(size, 24, 72, "quaternion_plate_size")
    results, values = {}, []
    for frame in range(4):
        phase = frame * math.tau / 4 + recipe.slice_phase
        angle = 0.55 * math.sin(phase)
        cosine, sine = math.cos(angle), math.sin(angle)
        axes = ((cosine, 0, 0, sine), (0, 1, 0, 0), (0, 0, 1, 0), (-sine, 0, 0, cosine))
        spec = Slice(
            axes=axes,
            constant=(-0.55, 0.2, 0.1, 0),
            offset=0.28 * math.cos(phase),
            cap=36,
        )
        rows = []
        for y in range(size):
            row = []
            j = (y + 0.5 - size / 2) * 2.3 / size
            for x in range(size):
                w = (x + 0.5 - size / 2) * 2.3 / size
                row.append(
                    ray_preview(spec, (w, j, -1.35), (0, 0, 1), 2.7, 33)["distance"]
                )
            rows.append(row)
        values.append(
            [
                0.025
                if depth is None
                else clamp(
                    0.4
                    + (2.7 - depth) * 0.13
                    + recipe.relief
                    * (0.15 if not x or row[x - 1] is None else depth - row[x - 1])
                )
                for row in rows
                for x, depth in enumerate(row)
            ]
        )
        results[str(frame)] = {"phase": phase, "slice": asdict(spec), "samples": rows}
    mosaic = [
        value
        for y in range(size)
        for panel in values
        for value in panel[y * size : (y + 1) * size]
    ]
    write_png(folder / "fourth-coordinate.png", size * 4, size, mosaic, stops)
    write_json(folder / "fourth-coordinate.field.json", results)
    return {
        "frames": len(results),
        "raysPerFrame": size**2,
        "raySamples": 33,
        "field": digest(results),
        "denseComparison": ray_oracle_report(),
    }


def exposure_plates(folder, recipe, stops):
    width, height = 360, 240
    frame_reports = {}
    for budget in (25_000, 200_000):
        started = time.perf_counter()
        spec = Flame(
            FLAME_MAPS,
            recipe.seed,
            budget,
            width=width,
            height=height,
            crop=(-recipe.crop, -recipe.crop, recipe.crop, recipe.crop),
        )
        counts, ink = flame_density(spec)
        frame_reports[str(budget)] = {
            "densitySeconds": time.perf_counter() - started,
            "usableBins": sum(c > 0 for c in counts),
            "samplesInCrop": sum(counts),
            "density": density_identity(counts, ink),
        }
        tones = (
            clamp(0.01 + density * (0.50 + 0.42 * tint) * alpha)
            for density, tint, alpha in flame_exposure(
                counts, ink, len(FLAME_MAPS), recipe.exposure, recipe.opacity
            )
        )
        write_png(folder / f"silk-exposure-{budget}.png", width, height, tones, stops)

    def variation(seed):
        counts, ink = flame_density(Flame(FLAME_MAPS, seed, 640, width=24, height=18))
        return density_identity(counts, ink), sum(counts) < 100

    return {
        "frames": frame_reports,
        "cohort": variation_report(tuple(range(32)), variation),
    }


def trajectories(folder, recipe, stops):
    points = lorenz((1, 1, 1), 0.005, 2160, burn=2400, stride=5)
    discrete = henon((0, 0), 1.4, 0.3, 840, burn=64)
    parts = [f'<rect width="100%" height="100%" fill="{color(stops, 0)}"/>']
    for panel, direction in enumerate((recipe.camera, recipe.camera + math.pi / 2)):
        sine, cosine = math.sin(direction), math.cos(direction)

        def project(p):
            x, y, z = p
            return f"{180 + 360 * panel + (x * cosine - y * sine) * 4.1 / recipe.crop:.3f},{274 - z * 4.65 / recipe.crop:.3f}"

        for weight, opacity in (
            (recipe.ribbon_width, 0.16),
            (recipe.ribbon_width * 0.45, 0.25),
        ):
            edges = ribbon(points, weight)
            for i, ((a, b), (c, d)) in enumerate(
                zip(edges[:-1], edges[1:], strict=True)
            ):
                fill = color(stops, 0.28 + 0.70 * (i % 319) / 318)
                quad = " ".join(map(project, (a, b, d, c)))
                parts.append(
                    f'<polygon points="{quad}" fill="{fill}" opacity="{opacity}"/>'
                )
    parts.extend(
        f'<circle cx="{360 + x * 202:.3f}" cy="{317 - y * 73:.3f}" r="0.62" fill="{color(stops, 0.78)}"/>'
        for x, y in discrete
    )
    svg(folder / "ribbon-and-return.svg", 720, 365, "Ribbon and return", parts)
    return {
        "lorenz": digest(points),
        "henon": digest(discrete),
        "trajectoryPoints": len(points),
    }


def ornaments(folder, recipe, stops):
    cells = ammann_beenker(5, 4, (0.17 + recipe.window_drift, -0.23))
    substitution = penrose(4)
    disk = hyperbolic_disk(depth=9, pixels=290, minimum=12)
    rect = f'<rect width="100%" height="100%" fill="{color(stops, 0)}"/>'
    parts = [
        rect,
        '<defs><clipPath id="crop"><rect x="17" y="25" width="270" height="270"/></clipPath></defs>',
        '<g clip-path="url(#crop)">',
    ]
    styles = {"square": 0.56, "rhomb": 0.31, "thick": 0.76, "thin": 0.47}
    geometry = [
        [c["geometry"] for c in cells],
        [],
        [c["geometry"] for c in disk["cells"]],
    ]
    motifs = []

    def tiles(items, center, scale, group):
        for cell in items:
            points = [(center + a * scale, 160 + b * scale) for a, b in cell["points"]]
            shape = " ".join(f"{a:.4f},{b:.4f}" for a, b in points)
            identity = cell["geometry"]
            parts.append(
                f'<polygon data-geometry="{identity}" points="{shape}" fill="{color(stops, styles[cell["kind"]])}" '
                f'stroke="{color(stops, 0.12)}" stroke-width="1"/>'
            )
            if recipe.ornament:
                motif = digest((identity, "lamplight-v1"))
                motifs.append(motif)
                mx, my = (sum(axis) / len(points) for axis in zip(*points, strict=True))
                for x, y in points:
                    px, py = 0.76 * mx + 0.24 * x, 0.76 * my + 0.24 * y
                    parts.append(
                        f'<circle data-ornament="{motif}" cx="{px:.3f}" cy="{py:.3f}" r="1.25" '
                        f'fill="{color(stops, 0.88)}"/>'
                    )
            if group == 1:
                geometry[1].append(identity)

    tiles(cells, 152, 43 * recipe.mosaic_scale, 0)
    parts.append("</g>")
    tiles(
        substitution["rhombs"] + substitution["boundary"],
        458,
        127 * recipe.mosaic_scale,
        1,
    )
    parts.append(
        f'<circle cx="765" cy="160" r="141" fill="{color(stops, 0.08)}" stroke="{color(stops, 0.65)}"/>'
    )
    parts.append('<g transform="translate(605 0)">')
    for cell in disk["cells"]:
        path = arc_path(cell["vertices"], 140, 160)
        paint = 0.29 + 0.11 * (cell["depth"] % 5)
        parts.append(
            f'<path data-geometry="{cell["geometry"]}" d="{path}" fill="{color(stops, paint)}" '
            f'stroke="{color(stops, 0.12)}" stroke-width="0.7"/>'
        )
    parts.append("</g>")
    svg(
        folder / "three-floors.svg",
        925,
        320,
        "Three floors for an imagined observatory",
        parts,
    )
    branches = recursive_branches(8, turn=0.38 + 0.23 * recipe.mosaic_scale)
    ink = [rect]
    for branch in branches:
        (x1, y1), (x2, y2) = branch["begin"], branch["end"]
        layer = len(branch["path"])
        for sign in (-1, 1):
            ink.append(
                f'<line x1="{180 + 98 * x1:.4f}" y1="{160 + sign * 67 * y1:.4f}" '
                f'x2="{180 + 98 * x2:.4f}" y2="{160 + sign * 67 * y2:.4f}" '
                f'stroke="{color(stops, 0.91 - 0.065 * layer)}" stroke-width="{2.9 - 0.25 * layer}" '
                f'data-branch="{branch["path"]}"/>'
            )
    svg(folder / "recursive-lantern.svg", 360, 320, "Recursive lantern", ink)
    return {
        "geometry": digest(geometry),
        "ornament": digest(motifs),
        "branches": digest(branches),
        "counts": tuple(map(len, geometry)),
        "ammannBoundaryEdges": sum(n == 1 for n in edge_counts(cells).values()),
        "diskCutoff": disk["cutoff"],
    }


def pigment_atlas(folder, recipe, stops):
    grid = Grid(64, 48)
    width, height = grid.width, grid.height
    seed = seed_pattern(grid, recipe.seed)
    u = tuple(1 - 0.49 * v for v in seed)
    soft = tuple(
        clamp((1 - abs(math.hypot(i % width - 32, i // width - 24) - 7) / 4) * 0.37)
        for i in range(grid.size)
    )
    dye = brush(grid, seed, (31, 24), 6, 0.7)
    velocity = tuple(
        (-(i // width - 24) * 0.044, (i % width - 32) * 0.044) for i in range(grid.size)
    )
    states = [(u, seed), (u, seed)]
    fields_by_name = {}
    history = {}
    stability = []
    clipped = 0
    state_seconds = 0.0
    for frame in range(recipe.frame + 1):
        previous = fields_by_name
        fields_by_name = {
            "feed-base": states[0][1],
            "feed-raised": states[1][1],
            "soft": soft,
            "pigment": dye,
        }
        state_diagnostics = {
            name: diagnostics(grid, values, previous.get(name))
            for name, values in fields_by_name.items()
        }
        stability.append(
            {"frame": frame, "leniaClipped": clipped, "panels": state_diagnostics}
        )
        if frame in {0, 16, 32, 64, recipe.frame}:
            history[str(frame)] = {
                name: {
                    "values": values,
                    "field": digest(values),
                    "diagnostics": state_diagnostics[name],
                    "dominantAxisFrequencies": spatial_frequency(grid, values),
                }
                for name, values in fields_by_name.items()
            }
        if frame == recipe.frame:
            break
        started = time.perf_counter()
        states = [
            reaction(grid, a, b, GrayScott(feed=feed))
            for (a, b), feed in zip(
                states, (recipe.feed, recipe.feed + 0.008), strict=True
            )
        ]
        soft, clipped = lenia_step(grid, soft, radius=4, center=0.16, width=0.047)
        injection = tuple(
            max(carried, 0.24 * reactant)
            for carried, reactant in zip(dye, states[0][1], strict=True)
        )
        dye = advect(grid, injection, velocity, dt=0.85)
        state_seconds += time.perf_counter() - started
    magnify = 3
    pixels = (
        clamp(panel[y * width + x] * gain)
        for y in range(height)
        for _ in range(magnify)
        for panel, gain in zip(
            fields_by_name.values(), (2.2, 2.2, 1.5, 2.0), strict=True
        )
        for x in range(width)
        for _ in range(magnify)
    )
    write_png(
        folder / "four-pigment-states.png",
        4 * width * magnify,
        height * magnify,
        pixels,
        stops,
    )
    write_json(
        folder / "four-pigment-states.field.json",
        {"grid": asdict(grid), "frames": history, "stability": stability},
    )
    return {
        "secondsPerFrame": state_seconds / max(1, recipe.frame),
        "clock": recipe.frame,
        "panels": {
            name: {
                "field": data["field"],
                "dominantAxisFrequencies": data["dominantAxisFrequencies"],
                **data["diagnostics"],
            }
            for name, data in history[str(recipe.frame)].items()
        },
    }


def render(folder, recipe, orbit_cache=None):
    folder.mkdir()
    write_json(folder / "recipe.json", asdict(recipe))
    reports = {}
    for function in (
        orbit_plate,
        quaternion_plates,
        exposure_plates,
        trajectories,
        ornaments,
        pigment_atlas,
    ):
        started = time.perf_counter()
        stops = PALETTES[recipe.palette]
        report = (
            orbit_plate(folder, recipe, stops, orbit_cache)
            if function is orbit_plate
            else function(folder, recipe, stops)
        )
        reports[function.__name__] = {
            "elapsedSeconds": time.perf_counter() - started,
            **report,
        }
    identity = {}
    for path in sorted(folder.iterdir()):
        identity[path.name] = "sha256:" + hashlib.sha256(path.read_bytes()).hexdigest()
    revision = subprocess.run(
        ["git", "rev-parse", "HEAD"],
        cwd=Path(__file__).parent,
        capture_output=True,
        text=True,
        check=False,
    )
    status = subprocess.run(
        ["git", "status", "--porcelain"],
        cwd=Path(__file__).parent,
        capture_output=True,
        text=True,
        check=False,
    )
    write_json(
        folder / "evidence.json",
        {
            "version": 1,
            "runtime": {
                "python": sys.version.split()[0],
                "machine": platform.machine(),
                "system": platform.system(),
                "graphics": "not-used",
            },
            "revision": revision.stdout.strip() if revision.returncode == 0 else None,
            "worktreeDirty": bool(status.stdout.strip())
            if status.returncode == 0
            else None,
            "peakRssBytes": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
            * (1 if sys.platform == "darwin" else 1024),
            "evidenceClass": "synthetic",
            "data": "original-synthetic",
            "reports": reports,
            "methods": catalog(),
            "files": identity,
        },
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "output", type=Path, help="a new directory for the study and evidence"
    )
    parser.add_argument(
        "--recipe", type=Path, help="a version 1 recipe generated by this tool"
    )
    parser.add_argument(
        "--orbit-cache",
        type=Path,
        help="reuse a tidal-orbits.field.json for a display-only edit",
    )
    args = parser.parse_args()
    recipe = Recipe()
    if args.recipe is not None:
        data = json.loads(args.recipe.read_text(encoding="utf-8"))
        if not isinstance(data, dict) or set(data) != {
            field.name for field in fields(Recipe)
        }:
            parser.error("the recipe must contain all version 1 controls")
        recipe = replace(recipe, **data)
    render(args.output, recipe, args.orbit_cache)


if __name__ == "__main__":
    main()
