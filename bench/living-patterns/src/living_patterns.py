"""Three independent bounded field updates and a pigment-independent checkpoint trail."""

from dataclasses import dataclass
import math
import random

from art_support import bounded, digest, integer


@dataclass(frozen=True)
class Grid:
    width: int
    height: int
    boundary: str = "wrap"

    def __post_init__(self):
        integer(self.width, 2, 160, "field_width")
        integer(self.height, 2, 160, "field_height")
        if self.boundary not in ("wrap", "clamp"):
            raise ValueError("field_boundary")

    def index(self, x, y):
        if self.boundary == "wrap":
            return (y % self.height) * self.width + x % self.width
        return min(self.height - 1, max(0, y)) * self.width + min(
            self.width - 1, max(0, x)
        )

    @property
    def size(self):
        return self.width * self.height


def _check(grid, field, limit=1):
    if len(field) != grid.size:
        raise ValueError("field_extent")
    if any(not math.isfinite(value) or value < 0 or value > limit for value in field):
        raise ValueError("unstable_field_state")


@dataclass(frozen=True)
class GrayScott:
    diffuse_u: float = 0.18
    diffuse_v: float = 0.09
    feed: float = 0.0367
    kill: float = 0.0649
    dt: float = 1


def reaction(grid, u, v, setup=GrayScott()):
    _check(grid, u, 2)
    _check(grid, v, 2)
    if u is v:
        raise ValueError("aliased_reaction_channels")
    a = bounded(setup.diffuse_u, 0, 0.25, "reaction_diffusion")
    b = bounded(setup.diffuse_v, 0, 0.25, "reaction_diffusion")
    dt = bounded(setup.dt, 0.001, 2, "reaction_step")
    feed = bounded(setup.feed, 0, 0.1, "reaction_feed")
    kill = bounded(setup.kill, 0, 0.12, "reaction_kill")
    if max(a, b) * dt > 0.25:
        raise ValueError("unstable_diffusion_step")
    out_u, out_v = [], []
    for i, (p, q) in enumerate(zip(u, v, strict=True)):
        x, y = i % grid.width, i // grid.width
        neighbors = (
            grid.index(x - 1, y),
            grid.index(x + 1, y),
            grid.index(x, y - 1),
            grid.index(x, y + 1),
        )
        term = p * q * q
        out_u.append(
            p
            + dt * (a * (sum(u[k] for k in neighbors) - 4 * p) - term + feed * (1 - p))
        )
        out_v.append(
            q
            + dt
            * (b * (sum(v[k] for k in neighbors) - 4 * q) + term - (feed + kill) * q)
        )
    _check(grid, out_u, 2)
    _check(grid, out_v, 2)
    return tuple(out_u), tuple(out_v)


def ring_kernel(radius, shell=0.55):
    integer(radius, 2, 12, "lenia_radius")
    bounded(shell, 0.2, 0.8, "lenia_shell")
    weights = []
    for y in range(-radius, radius + 1):
        for x in range(-radius, radius + 1):
            t = math.hypot(x, y) / radius
            if 0 < t < 1:
                weights.append((x, y, math.exp(-0.5 * ((t - shell) / 0.18) ** 2)))
    total = sum(weight for _, _, weight in weights)
    return tuple((x, y, w / total) for x, y, w in weights)


def convolution(grid, field, kernel):
    _check(grid, field)
    if not kernel or len(kernel) * grid.size > 9_000_000:
        raise ValueError("convolution_budget")
    if any(
        type(x) is not int
        or type(y) is not int
        or abs(x) > 12
        or abs(y) > 12
        or not math.isfinite(w)
        or w < 0
        for x, y, w in kernel
    ) or not math.isclose(sum(w for _, _, w in kernel), 1, rel_tol=0, abs_tol=1e-12):
        raise ValueError("invalid_convolution_kernel")
    return tuple(
        sum(
            w * field[grid.index(i % grid.width + x, i // grid.width + y)]
            for x, y, w in kernel
        )
        for i in range(grid.size)
    )


def lenia_step(grid, field, radius=4, center=0.15, width=0.035, dt=0.1):
    bounded(center, 0.01, 0.99, "lenia_growth_center")
    bounded(width, 0.005, 0.3, "lenia_growth_width")
    bounded(dt, 0.001, 0.25, "lenia_step")
    potential = convolution(grid, field, ring_kernel(radius))
    growth = tuple(
        2 * math.exp(-0.5 * ((v - center) / width) ** 2) - 1 for v in potential
    )
    raw = tuple(v + dt * g for v, g in zip(field, growth, strict=True))
    values = tuple(min(1, max(0, v)) for v in raw)
    return values, sum(v < 0 or v > 1 for v in raw)


def advect(grid, dye, velocity, dt=1):
    """Semi-Lagrangian sample in cells per time unit. Values are not renormalized to force mass."""
    _check(grid, dye, 2)
    bounded(dt, 0, 2, "advection_step")
    if len(velocity) != grid.size:
        raise ValueError("velocity_extent")
    result = []
    for i, (u, v) in enumerate(velocity):
        x = i % grid.width - dt * bounded(u, -4, 4, "advection_velocity")
        y = i // grid.width - dt * bounded(v, -4, 4, "advection_velocity")
        ix, iy = math.floor(x), math.floor(y)
        tx, ty = x - ix, y - iy
        value = sum(
            dye[grid.index(ix + dx, iy + dy)] * wx * wy
            for dx, wx in enumerate((1 - tx, tx))
            for dy, wy in enumerate((1 - ty, ty))
        )
        result.append(value)
    return tuple(result)


def brush(grid, field, center, radius, value):
    _check(grid, field)
    bounded(radius, 0.5, max(grid.width, grid.height) / 2, "brush_radius")
    bounded(value, 0, 1, "brush_value")
    x = bounded(center[0], 0, grid.width - 1, "brush_center")
    y = bounded(center[1], 0, grid.height - 1, "brush_center")
    return tuple(
        value if math.hypot(i % grid.width - x, i // grid.width - y) <= radius else old
        for i, old in enumerate(field)
    )


def seed_pattern(grid, seed, spots=9):
    integer(seed, 0, 0xFFFFFFFF, "field_seed")
    integer(spots, 1, 32, "field_spots")
    rng = random.Random(seed)
    field = (0.0,) * grid.size
    for _ in range(spots):
        field = brush(
            grid,
            field,
            (rng.randrange(grid.width), rng.randrange(grid.height)),
            rng.uniform(0.5, max(0.5, min(grid.width, grid.height) / 5)),
            rng.uniform(0.32, 0.65),
        )
    return field


def diagnostics(grid, field, previous=None):
    if len(field) != grid.size or any(
        not math.isfinite(v) or not 0 <= v <= 2 for v in field
    ):
        return {"status": "unstable"}
    coverage = sum(v > 0.15 for v in field) / grid.size
    mass = sum(field)
    change = (
        None
        if previous is None
        else max(abs(a - b) for a, b in zip(previous, field, strict=True))
    )
    gradient = sum(
        abs(v - field[grid.index(i % grid.width + 1, i // grid.width)])
        + abs(v - field[grid.index(i % grid.width, i // grid.width + 1)])
        for i, v in enumerate(field)
    )
    if max(field) <= 1e-8:
        status = "extinct"
    elif min(field) >= 0.98:
        status = "saturated"
    elif change is not None and change <= 1e-10:
        status = "frozen"
    else:
        status = "active"
    return {
        "status": status,
        "mass": mass,
        "coverage": coverage,
        "change": change,
        "meanNeighbourDifference": gradient / (2 * grid.size),
    }


def checkpoints(grid, initial, update, frames):
    """Checkpoint simulation on one declared clock; the caller owns the bounded update."""
    if not frames or len(frames) > 32 or tuple(sorted(set(frames))) != frames:
        raise ValueError("invalid_checkpoints")
    integer(frames[-1], 0, 256, "field_steps")
    if frames[0] < 0 or (frames[-1] + 1) * grid.size > 4_000_000:
        raise ValueError("field_checkpoint_budget")
    selected = set(frames)
    previous = None
    state = tuple(initial)
    _check(grid, state, 2)
    for frame in range(frames[-1] + 1):
        if frame in selected:
            yield {
                "frame": frame,
                "values": state,
                "identity": digest(state),
                "diagnostics": diagnostics(grid, state, previous),
            }
        if frame < frames[-1]:
            previous, state = state, tuple(update(state))
            _check(grid, state, 2)


def spatial_frequency(grid, field):
    """Dominant non-DC axis frequencies in cycles/cell, including Nyquist."""
    _check(grid, field, 2)

    def peak(lines, length):
        mean = sum(field) / grid.size
        centered = [tuple(value - mean for value in line) for line in lines]
        strongest, frequency = 0.0, None
        for bin_index in range(1, length // 2 + 1):
            kernel = tuple(
                complex(math.cos(w), math.sin(w))
                for w in (math.tau * bin_index * i / length for i in range(length))
            )
            power = sum(
                abs(
                    sum(
                        value * basis for value, basis in zip(line, kernel, strict=True)
                    )
                )
                ** 2
                for line in centered
            )
            if power > max(1e-20, strongest):
                strongest, frequency = power, bin_index / length
        return frequency

    rows = (field[i : i + grid.width] for i in range(0, grid.size, grid.width))
    cols = (field[i :: grid.width] for i in range(grid.width))
    return {"horizontal": peak(rows, grid.width), "vertical": peak(cols, grid.height)}
