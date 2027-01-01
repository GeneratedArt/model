"""Bounded complex and quaternion experiments. A cap produces unresolved samples."""

from dataclasses import dataclass
import math

from art_support import bounded, integer


@dataclass(frozen=True)
class ComplexSpec:
    family: str = "mandelbrot"
    power: int = 2
    constant: tuple[float, float] = (-0.745, 0.113)
    cap: int = 160
    bailout: float = 2.0
    trap: tuple[float, float, float] = (0.25, 0.1, 0.35)


def _complex_spec(spec):
    if spec.family not in ("mandelbrot", "julia"):
        raise ValueError("unsupported_fractal_family")
    integer(spec.power, 2, 5, "fractal_power")
    integer(spec.cap, 1, 2048, "fractal_iteration_budget")
    bounded(spec.bailout, 2, 32, "fractal_bailout")
    for value in (*spec.constant, *spec.trap[:2]):
        bounded(value, -16, 16, "fractal_parameter")
    bounded(spec.trap[2], 0, 16, "orbit_trap_radius")
    if spec.family == "julia" and abs(complex(*spec.constant)) > spec.bailout:
        raise ValueError("julia_escape_bound")


def _orbit(spec, point):
    if spec.family == "mandelbrot":
        z, c, derivative, parameter = 0j, point, 0j, 1
    else:
        z, c, derivative, parameter = point, complex(*spec.constant), 1 + 0j, 0
    tx, ty, radius = spec.trap
    center = complex(tx, ty)
    smallest = math.inf
    escape = None
    for step in range(1, spec.cap + 1):
        if derivative is not None:
            derivative = spec.power * z ** (spec.power - 1) * derivative + parameter
            if not (math.isfinite(derivative.real) and math.isfinite(derivative.imag)):
                derivative = None
        z = z**spec.power + c
        magnitude = abs(z)
        smallest = min(smallest, abs(abs(z - center) - radius))
        if magnitude > spec.bailout:
            estimate = (
                magnitude * math.log(magnitude) / abs(derivative)
                if derivative not in (0, None)
                else None
            )
            smooth = step + 1 - math.log(math.log(magnitude)) / math.log(spec.power)
            escape = {"steps": step, "smooth": smooth, "distance": estimate}
            break
    return {
        "escape": escape,
        "trapDistance": smallest,
        "status": "escaped" if escape else "unresolved",
    }


def orbit(spec, x, y):
    _complex_spec(spec)
    return _orbit(
        spec,
        complex(
            bounded(x, -32, 32, "invalid_fractal_coordinate"),
            bounded(y, -32, 32, "invalid_fractal_coordinate"),
        ),
    )


def tile(spec, width, height, center, span, region=None):
    """Pixel centers are determined by the complete grid, including in cropped tiles."""
    _complex_spec(spec)
    integer(width, 1, 512, "fractal_grid")
    integer(height, 1, 512, "fractal_grid")
    cx, cy = (bounded(n, -16, 16, "fractal_center") for n in center)
    pixel = bounded(span, 1e-20, 16, "fractal_span") / width
    x, y, w, h = region if region is not None else (0, 0, width, height)
    integer(x, 0, width - 1, "fractal_region")
    integer(y, 0, height - 1, "fractal_region")
    integer(w, 1, width - x, "fractal_region")
    integer(h, 1, height - y, "fractal_region")
    if w * h * spec.cap > 25_000_000:
        raise ValueError("fractal_work_budget")
    xs = [cx + (i + 0.5 - width / 2) * pixel for i in range(-1, width + 1)]
    ys = [cy + (i + 0.5 - height / 2) * pixel for i in range(-1, height + 1)]
    if not all(a < b for axis in (xs, ys) for a, b in zip(axis, axis[1:])):
        raise ValueError("fractal_precision_exhausted")
    return [
        _orbit(spec, complex(xs[col + 1], ys[row + 1]))
        for row in range(y, y + h)
        for col in range(x, x + w)
    ]


def _dot(a, b):
    return sum(x * y for x, y in zip(a, b, strict=True))


IDENTITY = (
    (1.0, 0.0, 0.0, 0.0),
    (0.0, 1.0, 0.0, 0.0),
    (0.0, 0.0, 1.0, 0.0),
    (0.0, 0.0, 0.0, 1.0),
)


@dataclass(frozen=True)
class Slice:
    axes: tuple[tuple[float, ...], ...] = IDENTITY
    offset: float = 0
    constant: tuple[float, float, float, float] = (-0.6, 0.3, 0, 0)
    cap: int = 64
    bailout: float = 2


def _slice(spec):
    integer(spec.cap, 1, 512, "slice_iteration_budget")
    bounded(spec.offset, -4, 4, "slice_offset")
    bounded(spec.bailout, 2, 8, "slice_bailout")
    if len(spec.axes) != 4 or any(
        len(v) != 4 or any(not math.isfinite(n) for n in v) for v in spec.axes
    ):
        raise ValueError("invalid_slice_basis")
    for i, a in enumerate(spec.axes):
        for j, b in enumerate(spec.axes):
            if abs(_dot(a, b) - (i == j)) > 1e-10:
                raise ValueError("invalid_slice_basis")
    if len(spec.constant) != 4:
        raise ValueError("invalid_slice_constant")
    norm = math.hypot(*spec.constant)
    if not math.isfinite(norm) or norm > spec.bailout:
        raise ValueError("slice_escape_bound")


def _quadratic(spec, point):
    q = tuple(
        sum(
            coordinate * axis[i]
            for coordinate, axis in zip((*point, spec.offset), spec.axes, strict=True)
        )
        for i in range(4)
    )
    a, b, c, d = spec.constant
    for step in range(1, spec.cap + 1):
        w, x, y, z = q
        q = (
            w * w - x * x - y * y - z * z + a,
            2 * w * x + b,
            2 * w * y + c,
            2 * w * z + d,
        )
        if _dot(q, q) > spec.bailout * spec.bailout:
            return step
    return None


def slice_escape(spec, point):
    _slice(spec)
    where = tuple(bounded(n, -8, 8, "invalid_slice_coordinate") for n in point)
    if len(where) != 3:
        raise ValueError("invalid_slice_coordinate")
    return _quadratic(spec, where)


def ray_preview(spec, origin, direction, length, samples):
    """Fixed ray sampling locates a finite-cap candidate; it makes no surface bound."""
    _slice(spec)
    integer(samples, 2, 256, "slice_ray_budget")
    bounded(length, 0.001, 4, "slice_ray_length")
    if (
        len(origin) != 3
        or len(direction) != 3
        or not math.isclose(math.hypot(*direction), 1, abs_tol=1e-10)
    ):
        raise ValueError("invalid_slice_ray")
    for n in origin:
        bounded(n, -4, 4, "invalid_slice_origin")
    for i in range(samples):
        distance = length * i / (samples - 1)
        point = tuple(a + distance * v for a, v in zip(origin, direction, strict=True))
        if _quadratic(spec, point) is None:
            return {
                "status": "finite_cap_candidate",
                "distance": distance,
                "samples": i + 1,
            }
    return {"status": "no_candidate_at_budget", "distance": None, "samples": samples}
