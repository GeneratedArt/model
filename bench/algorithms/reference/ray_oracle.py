"""Dense reference ray observations using independently expanded Hamilton products."""

import random

from fractal_space import Slice, ray_preview


def ray_oracle_report():
    spec = Slice(constant=(-0.55, 0.2, 0.1, 0), offset=0.15, cap=36)
    rng = random.Random(55)
    report = {
        "seed": 55,
        "rays": 16,
        "coarseSamples": 65,
        "denseSamples": 257,
        "denseCandidates": 0,
        "misses": 0,
        "invalidCandidates": 0,
    }
    for _ in range(report["rays"]):
        y, z = rng.uniform(-0.6, 0.6), rng.uniform(-0.6, 0.6)

        def dense_candidate(x):
            p = (x, y, z, 0.15)
            for _ in range(36):
                w, i, j, k = p
                p = (
                    w * w - i * i - j * j - k * k - 0.55,
                    w * i + i * w + j * k - k * j + 0.2,
                    w * j - i * k + j * w + k * i + 0.1,
                    w * k + i * j - j * i + k * w,
                )
                if sum(v * v for v in p) > 4:
                    return False
            return True

        coarse = ray_preview(spec, (-1.5, y, z), (1, 0, 0), 3, report["coarseSamples"])
        dense = any(
            dense_candidate(-1.5 + 3 * i / (report["denseSamples"] - 1))
            for i in range(report["denseSamples"])
        )
        depth = coarse["distance"]
        report["denseCandidates"] += dense
        report["misses"] += dense and depth is None
        report["invalidCandidates"] += depth is not None and not dense_candidate(
            -1.5 + depth
        )
    return report
