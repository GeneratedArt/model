"""Independent finite references and injected mathematical defects."""

from collections import Counter
from dataclasses import replace
from decimal import Decimal as D, localcontext
import math
import random
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from art_support import digest, variation_report
from render_art_studies import PALETTES, Recipe, orbit_plate
from ray_oracle import ray_oracle_report
from study_catalog import catalog, study
from fractal_space import ComplexSpec, Slice, orbit, tile, slice_escape, ray_preview
from attractor_art import (
    Flame,
    FlameMap,
    flame_density,
    lane_samples,
    reduce_density,
    density_identity,
    flame_exposure,
    henon,
    lorenz,
    ribbon,
)
from nonperiodic_design import (
    ammann_beenker,
    _window_contains,
    edge_counts,
    fundamental_triangle,
    geodesic,
    reflect,
    hyperbolic_disk,
    arc_path,
    penrose,
    recursive_branches,
)
from living_patterns import (
    Grid,
    GrayScott,
    advect,
    brush,
    convolution,
    diagnostics,
    lenia_step,
    reaction,
    ring_kernel,
    seed_pattern,
    checkpoints,
    spatial_frequency,
)
from make_vectors import lorenz as reference_lorenz
from array import array


class FractalTest(unittest.TestCase):
    def test_strict_boundary_conjugacy_and_palette_independent_tiles(self):
        spec = ComplexSpec(cap=80)
        self.assertEqual(orbit(spec, -2, 0)["status"], "unresolved")
        self.assertEqual(orbit(spec, 2, 0)["escape"]["steps"], 2)
        self.assertEqual(orbit(spec, 2.01, 0)["escape"]["steps"], 1)
        for x, y in ((-0.5, 0.59), (0.25, 0.54), (0.1, 0.7), (0.8, 0.4)):
            self.assertEqual(orbit(spec, x, y)["escape"], orbit(spec, x, -y)["escape"])
        first = orbit(spec, 1, 0.23)
        shifted = orbit(replace(spec, trap=(-0.7, 0.3, 0.1)), 1, 0.23)
        self.assertEqual(first["escape"], shifted["escape"])
        self.assertNotEqual(first["trapDistance"], shifted["trapDistance"])
        grid = tile(spec, 12, 8, (-0.6, 0.01), 2.1)
        cropped = tile(spec, 12, 8, (-0.6, 0.01), 2.1, (4, 2, 4, 3))
        self.assertEqual(
            cropped, [grid[y * 12 + x] for y in range(2, 5) for x in range(4, 8)]
        )
        with self.assertRaisesRegex(ValueError, "precision_exhausted"):
            tile(spec, 12, 8, (1, 0), 1e-20)
        with self.assertRaisesRegex(ValueError, "iteration_budget"):
            orbit(replace(spec, cap=2049), 0, 0)

    def test_julia_zero_derivative_and_quaternion_complex_subspace(self):
        instant = orbit(ComplexSpec(family="julia", constant=(1.5, 0)), 0, 0)
        self.assertEqual(instant["escape"]["steps"], 2)
        self.assertIsNone(instant["escape"]["distance"])
        rng = random.Random(44)
        spec = Slice(cap=80, constant=(-0.6, 0.28, 0, 0))
        pair = ComplexSpec(family="julia", constant=(-0.6, 0.28), cap=80)
        for _ in range(80):
            x, y = rng.uniform(-1.5, 1.5), rng.uniform(-1.5, 1.5)
            expected = orbit(pair, x, y)["escape"]
            self.assertEqual(
                slice_escape(spec, (x, y, 0)),
                None if expected is None else expected["steps"],
            )
        with self.assertRaisesRegex(ValueError, "slice_basis"):
            slice_escape(replace(spec, axes=(spec.axes[0],) * 4), (0, 0, 0))
        with self.assertRaisesRegex(ValueError, "fractal_coordinate"):
            orbit(pair, math.nan, 0)

    def test_ray_candidates_against_independently_expanded_quaternion_squares(self):
        report = ray_oracle_report()
        self.assertGreater(report["denseCandidates"], 0)
        self.assertLessEqual(report["misses"], 2)
        self.assertEqual(report["invalidCandidates"], 0)
        self.assertEqual(
            ray_preview(Slice(), (-1.5, 2, 2), (1, 0, 0), 3, 2)["status"],
            "no_candidate_at_budget",
        )


MAPS = (
    FlameMap((0.55, -0.14, 0.14, 0.55, -0.43, 0.18), 3, "linear"),
    FlameMap((0.66, -0.28, 0.28, 0.66, 0.42, 0.05), 4, "swirl"),
    FlameMap((0.53, 0.38, -0.4, 0.51, 0.02, -0.51), 2, "sinusoidal"),
)


class AttractorTest(unittest.TestCase):
    def test_contracting_map_warmup_and_seed_frequencies(self):
        known = Flame((FlameMap((0.5, 0, 0, 0.5, 0.3, -0.2), 1),), 17, 128, warmup=50)
        self.assertTrue(
            all(
                math.dist(point, (0.6, -0.4)) < 1e-13
                for point, _ in lane_samples(known, 0)
            )
        )
        self.assertTrue(
            any(
                math.dist(point, (0.6, -0.4)) > 0.01
                for point, _ in lane_samples(replace(known, warmup=0), 0)
            )
        )
        spec = Flame(MAPS, 281, 16384)
        hits = Counter(index for _, index in lane_samples(spec, 0))
        changed = replace(
            spec, maps=(replace(MAPS[0], weight=4), replace(MAPS[1], weight=3), MAPS[2])
        )
        swapped = Counter(index for _, index in lane_samples(changed, 0))
        self.assertLess(hits[0], hits[1])
        self.assertGreater(swapped[0], swapped[1])

    def test_reduction_is_order_independent_and_protects_the_accumulator(self):
        spec = Flame(MAPS, 12, 4096, width=36, height=28)
        a, b = flame_density(spec)
        self.assertEqual((a, b), flame_density(spec, (3, 1, 2, 0)))
        identity = density_identity(a, b)
        self.assertNotEqual(
            flame_exposure(a, b, 3, 2, 0.8), flame_exposure(a, b, 3, 0.5, 1)
        )
        self.assertEqual(density_identity(a, b), identity)
        longer, _ = flame_density(replace(spec, samples=8192))
        self.assertTrue(
            all(left <= right for left, right in zip(a, longer, strict=True))
        )
        self.assertEqual(flame_exposure([0], [0], 3), [(0, 0, 0)])
        target = array("Q", [4, (1 << 64) - 1])
        with self.assertRaisesRegex(ValueError, "density_overflow"):
            reduce_density(target, array("Q", [1, 1]))
        self.assertEqual(target, array("Q", [4, (1 << 64) - 1]))

    def test_32_seed_cohort_catches_a_constant_or_empty_flame(self):
        def sample(seed):
            counts, ink = flame_density(Flame(MAPS, seed, 640, width=24, height=18))
            return density_identity(counts, ink), sum(counts) < 100

        expected = variation_report(tuple(range(32)), sample)
        self.assertTrue(expected["passesVariation"])
        self.assertFalse(
            variation_report(tuple(range(32)), lambda _: sample(0))["passesVariation"]
        )
        self.assertFalse(
            variation_report(tuple(range(32)), lambda seed: (str(seed), True))[
                "passesVariation"
            ]
        )

    def test_lorenz_early_reference_late_histogram_and_ribbon_basis(self):
        trace = lorenz((1, 1, 1), 0.002, 501)
        target = reference_lorenz("1.0")
        # Existing #22 uses high precision Taylor series instead of RK4.
        self.assertTrue(
            all(
                abs(x - float(y)) < 2e-6 for x, y in zip(trace[-1], target, strict=True)
            )
        )
        a = lorenz((1, 1, 1), 0.005, 12000, burn=6000, stride=3)
        b = lorenz((1, 1, 1), 0.005, 12000, burn=6000, stride=3, precision="f32-state")
        ha, hb = [Counter(int(z / 4) for _, _, z in seq) for seq in (a, b)]
        self.assertLess(
            sum(abs(ha[i] - hb[i]) for i in ha.keys() | hb.keys()) / len(a), 0.27
        )
        woven = ribbon(trace[:64], 0.2)
        for i, (left, right) in enumerate(woven):
            tangent = [
                b - a
                for a, b in zip(
                    trace[max(0, i - 1)], trace[min(63, i + 1)], strict=True
                )
            ]
            cross = [b - a for a, b in zip(left, right, strict=True)]
            self.assertAlmostEqual(math.hypot(*cross), 0.2)
            self.assertAlmostEqual(
                sum(x * y for x, y in zip(tangent, cross, strict=True)), 0, places=10
            )
        self.assertEqual(
            henon((0, 0), 1.4, 0.3, 3),
            [(1.0, 0.0), (-0.3999999999999999, 0.3), (1.076, -0.11999999999999997)],
        )


class MosaicTest(unittest.TestCase):
    def test_finite_4d_patch_matches_decimal_halfplanes_and_internal_adjacency(self):
        limit = (1 + math.sqrt(2)) / 2
        self.assertTrue(_window_contains((-limit, 0), (0, 0)))
        self.assertFalse(_window_contains((limit, 0), (0, 0)))
        cells = ammann_beenker(4, 4)
        self.assertEqual(cells, ammann_beenker(6, 4))
        self.assertEqual(Counter(c["kind"] for c in cells), {"square": 28, "rhomb": 48})
        self.assertEqual(edge_counts(cells), edge_counts(list(reversed(cells))))
        self.assertEqual(Counter(edge_counts(cells).values()), {2: 133, 1: 38})
        with localcontext() as ctx:
            ctx.prec = 50
            h = D(2).sqrt() / 2
            limit = (1 + 2 * h) / 2

            def allowed(value, limit):
                return -limit <= value < limit

            for cell in cells:
                for a, b, c, d in cell["vertices"]:
                    x = D(a) + h * (d - b) - D("0.17")
                    y = h * (b + d) - c + D("0.23")
                    self.assertTrue(
                        all(
                            (
                                allowed(x, limit),
                                allowed(y, limit),
                                allowed(x + y, 1 + h),
                                allowed(x - y, 1 + h),
                            )
                        )
                    )
                points = cell["points"]
                self.assertTrue(
                    all(
                        math.isclose(math.dist(a, b), 1, abs_tol=1e-12)
                        for a, b in zip(points, points[1:] + points[:1], strict=True)
                    )
                )
        rng = random.Random(72)
        for _ in range(60):
            x, y = (rng.uniform(-1.6, 1.6) for _ in range(2))
            covers = 0
            for cell in cells:
                points = cell["points"]
                sides = [
                    (b[0] - a[0]) * (y - a[1]) - (b[1] - a[1]) * (x - a[0])
                    for a, b in zip(points, points[1:] + points[:1], strict=True)
                ]
                covers += all(side > 0 for side in sides) or all(
                    side < 0 for side in sides
                )
            self.assertEqual(covers, 1)
        periodic = [{"kind": "square"}] * 76
        self.assertNotEqual(
            Counter(c["kind"] for c in periodic), Counter(c["kind"] for c in cells)
        )

    def test_recursive_branches_preserve_ancestry(self):
        segments = recursive_branches(5, turn=math.pi / 4, shrink=0.5)
        self.assertEqual(len(segments), 63)
        by_path = {segment["path"]: segment for segment in segments}
        for path, segment in by_path.items():
            self.assertAlmostEqual(
                math.dist(segment["begin"], segment["end"]), 2 ** -len(path)
            )
            if path:
                self.assertEqual(segment["begin"], by_path[path[:-1]]["end"])
        self.assertEqual(
            recursive_branches(2, turn=math.pi / 4, shrink=0.5), segments[:7]
        )
        self.assertNotEqual(segments, recursive_branches(5, turn=0.3, shrink=0.5))

    def test_penrose_rhombs_or_boundary_triangles_and_hyperbolic_mirrors(self):
        patch = penrose(4)
        self.assertEqual(
            2 * len(patch["rhombs"]) + len(patch["boundary"]), patch["triangles"]
        )
        self.assertEqual(
            Counter(v["kind"] for v in patch["rhombs"]), {"thin": 60, "thick": 100}
        )
        for cell in patch["rhombs"]:
            cycle = cell["points"]
            lengths = [
                math.dist(a, b)
                for a, b in zip(cycle, cycle[1:] + cycle[:1], strict=True)
            ]
            self.assertLess(max(lengths) - min(lengths), 1e-12)
        a, b, c = fundamental_triangle(4, 6)
        center, r = geodesic(b, c)
        self.assertAlmostEqual(abs(center) ** 2 - r * r, 1)
        mirrored = reflect(b, c, a)
        self.assertLess(abs(reflect(b, c, mirrored) - a), 1e-12)
        disk = hyperbolic_disk(depth=8, minimum=4)
        self.assertEqual(
            len({cell["geometry"] for cell in disk["cells"]}), len(disk["cells"])
        )
        self.assertTrue(
            all(abs(z) < 1 for cell in disk["cells"] for z in cell["vertices"])
        )
        self.assertGreater(hyperbolic_disk(depth=8, minimum=22)["cutoff"], 0)
        self.assertIn(" A ", arc_path((a, b, c), 200, 200))
        with self.assertRaisesRegex(ValueError, "not_hyperbolic"):
            fundamental_triangle(3, 3)
        with self.assertRaisesRegex(ValueError, "disk_cell_budget"):
            hyperbolic_disk(depth=3, cap=1)


class FieldTest(unittest.TestCase):
    def test_hand_reaction_boundary_and_diagnostics(self):
        grid = Grid(4, 3)
        u = (0.5,) * grid.size
        v = (0.25,) * grid.size
        got = reaction(grid, u, v, GrayScott(0.1, 0.05, 0.04, 0.06, 0.5))
        self.assertAlmostEqual(got[0][0], 0.494375)
        self.assertAlmostEqual(got[1][0], 0.253125)
        self.assertEqual(diagnostics(grid, u, u)["status"], "frozen")
        self.assertEqual(diagnostics(grid, (0,) * grid.size)["status"], "extinct")
        self.assertEqual(diagnostics(grid, (1,) * grid.size)["status"], "saturated")
        self.assertEqual(
            diagnostics(grid, (math.nan,) * grid.size)["status"], "unstable"
        )
        with self.assertRaisesRegex(ValueError, "unstable_diffusion"):
            reaction(grid, u, v, GrayScott(0.25, 0.2, 0.04, 0.06, 2))
        with self.assertRaisesRegex(ValueError, "aliased"):
            reaction(grid, u, u)

    def test_continuous_normalization_and_advection_oracles(self):
        grid = Grid(5, 4)
        constant = (0.28,) * grid.size
        convolved = convolution(grid, constant, ring_kernel(4))
        self.assertTrue(all(abs(value - 0.28) < 1e-12 for value in convolved))
        grown, clipped = lenia_step(grid, constant, center=0.28, dt=0.1)
        self.assertTrue(all(abs(value - 0.38) < 1e-12 for value in grown))
        self.assertEqual(clipped, 0)
        dye = brush(grid, (0,) * grid.size, (0, 1), 0.5, 1)
        translated = advect(grid, dye, ((1, 0),) * grid.size)
        self.assertEqual(translated.index(1), 6)
        wrapped = advect(grid, dye, ((-1, 0),) * grid.size)
        self.assertEqual(wrapped.index(1), 9)
        self.assertNotEqual(
            advect(Grid(5, 4, "clamp"), dye, ((-1, 0),) * grid.size), wrapped
        )
        self.assertEqual(
            digest(seed_pattern(grid, 331)), digest(seed_pattern(grid, 331))
        )
        self.assertNotEqual(
            digest(seed_pattern(grid, 331)), digest(seed_pattern(grid, 332))
        )

    def test_field_checkpoint_and_spatial_frequency(self):
        grid = Grid(16, 12)
        stripes = tuple(
            0.5 + 0.25 * math.sin(math.tau * 3 * (i % 16) / 16)
            for i in range(grid.size)
        )
        self.assertEqual(
            spatial_frequency(grid, stripes), {"horizontal": 3 / 16, "vertical": None}
        )
        states = list(
            checkpoints(
                grid, stripes, lambda state: tuple(v * 0.5 for v in state), (0, 1, 4)
            )
        )
        self.assertEqual([state["frame"] for state in states], [0, 1, 4])
        self.assertEqual(states[0]["values"], stripes)
        self.assertEqual(states[-1]["values"], tuple(v / 16 for v in stripes))
        self.assertEqual(states[-1]["identity"], digest(states[-1]["values"]))

    def test_rendered_palette_edit_keeps_orbit_field_identical(self):
        with TemporaryDirectory() as first, TemporaryDirectory() as second:
            a = orbit_plate(Path(first), Recipe(), PALETTES["lagoon"])
            b = orbit_plate(
                Path(second),
                Recipe(palette="orchard"),
                PALETTES["orchard"],
                Path(first) / "tidal-orbits.field.json",
            )
            self.assertEqual(a["field"], b["field"])
            self.assertTrue(b["reusedCachedField"])
            with self.assertRaisesRegex(ValueError, "orbit_cache_recipe_mismatch"):
                orbit_plate(
                    Path(second),
                    Recipe(zoom=2),
                    PALETTES["lagoon"],
                    Path(first) / "tidal-orbits.field.json",
                )

            self.assertEqual(
                (Path(first) / "tidal-orbits.field.json").read_bytes(),
                (Path(second) / "tidal-orbits.field.json").read_bytes(),
            )
            self.assertNotEqual(
                (Path(first) / "tidal-orbits.png").read_bytes(),
                (Path(second) / "tidal-orbits.png").read_bytes(),
            )

    def test_method_catalog_is_closed(self):
        self.assertGreaterEqual(len(catalog()), 12)
        self.assertIs(study("gray-scott"), reaction)
        with self.assertRaisesRegex(ValueError, "unknown_art_method"):
            study("unknown")


if __name__ == "__main__":
    unittest.main()
