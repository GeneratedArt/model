"""Independent original four-space conformance fixtures using signed products."""

from itertools import combinations, product
import json
import math


def hypercube() -> tuple:
    vertices = tuple(product((-0.5, 0.5), repeat=4))
    edges = tuple((a, b) for a, b in combinations(vertices, 2)
                  if sum(x != y for x, y in zip(a, b, strict=True)) == 1)
    faces = tuple((axes, fixed) for axes in combinations(range(4), 2)
                  for fixed in product((-0.5, 0.5), repeat=2))
    cells = tuple(product(range(4), (-0.5, 0.5)))
    return vertices, edges, faces, cells


def slice_w(w: float) -> set[tuple]:
    vertices, edges, _, _ = hypercube()
    points = {p[:3] for p in vertices if math.isclose(p[3], w, rel_tol=0, abs_tol=1e-12)}
    for a, b in edges:
        if min(a[3], b[3]) < w < max(a[3], b[3]):
            points.add(a[:3])
    return points


if __name__ == "__main__":
    print(json.dumps({"incidence": [len(group) for group in hypercube()],
                      "mid": sorted(slice_w(0)), "boundary": sorted(slice_w(0.5)),
                      "exterior": sorted(slice_w(0.6))}))
