"""Small deterministic CPU reference for a discrete two-state quantum walk."""

from dataclasses import dataclass
import cmath
import math
import random


@dataclass(frozen=True)
class Walk:
    steps: int = 56
    radius: int = 56
    coin_angle: float = math.pi / 4
    coin_phase: float = 0
    initial: tuple[complex, complex] = (1 + 0j, 0j)


def _unit(values):
    return math.isclose(
        math.fsum(abs(value) ** 2 for value in values), 1, abs_tol=1e-12, rel_tol=0
    )


def coin(angle, phase):
    """Real reflection coin with a conjugate phase on its off-diagonal entries."""
    if not math.isfinite(angle) or not 0 <= angle <= math.pi / 2:
        raise ValueError("invalid_coin_angle")
    if not math.isfinite(phase) or abs(phase) > math.tau:
        raise ValueError("invalid_coin_phase")
    c, s = math.cos(angle), cmath.rect(math.sin(angle), phase)
    return ((complex(c), s), (s.conjugate(), complex(-c)))


def _validate(plan, matrix):
    if (
        type(plan.steps) is not int
        or type(plan.radius) is not int
        or not 0 <= plan.steps <= 128
        or not max(1, plan.steps) <= plan.radius <= 128
    ):
        raise ValueError("walk_lattice_budget")
    if (
        len(plan.initial) != 2
        or not all(cmath.isfinite(a) for a in plan.initial)
        or not _unit(plan.initial)
    ):
        raise ValueError("invalid_initial_state")
    if (
        len(matrix) != 2
        or any(
            len(row) != 2 or not all(cmath.isfinite(x) for x in row) or not _unit(row)
            for row in matrix
        )
        or abs(sum(a * b.conjugate() for a, b in zip(*matrix, strict=True))) > 1e-12
    ):
        raise ValueError("nonunitary_coin")


def evolve(plan=Walk(), *, matrix=None):
    """Yield coherent states. Coin 0 shifts left and coin 1 shifts right."""
    matrix = coin(plan.coin_angle, plan.coin_phase) if matrix is None else matrix
    _validate(plan, matrix)
    state = [(0j, 0j)] * (2 * plan.radius + 1)
    state[plan.radius] = plan.initial
    yield tuple(state)
    for step in range(1, plan.steps + 1):
        next_state = [[0j, 0j] for _ in state]
        for i in range(plan.radius - step + 1, plan.radius + step, 2):
            a, b = state[i]
            next_state[i - 1][0] = matrix[0][0] * a + matrix[0][1] * b
            next_state[i + 1][1] = matrix[1][0] * a + matrix[1][1] * b
        state = [(a, b) for a, b in next_state]
        yield tuple(state)


def classical(plan=Walk()):
    """Matched stochastic walk retaining coin-state transition probabilities."""
    matrix = coin(plan.coin_angle, plan.coin_phase)
    _validate(plan, matrix)
    transition = [[abs(entry) ** 2 for entry in row] for row in matrix]
    state = [(0.0, 0.0)] * (2 * plan.radius + 1)
    state[plan.radius] = tuple(abs(a) ** 2 for a in plan.initial)
    yield tuple(a + b for a, b in state)
    for step in range(1, plan.steps + 1):
        updated = [[0.0, 0.0] for _ in state]
        for i in range(plan.radius - step + 1, plan.radius + step, 2):
            a, b = state[i]
            updated[i - 1][0] = transition[0][0] * a + transition[0][1] * b
            updated[i + 1][1] = transition[1][0] * a + transition[1][1] * b
        state = [(a, b) for a, b in updated]
        yield tuple(a + b for a, b in state)


def observation(amplitudes):
    """Total probability and local relative phase of coin 1 against coin 0."""
    return (
        (abs(amplitudes[0]) ** 2 + abs(amplitudes[1]) ** 2),
        cmath.phase(amplitudes[1] * amplitudes[0].conjugate())
        if min(map(abs, amplitudes)) > 1e-12
        else None,
    )


def measure(state, shots, seed):
    if (
        type(shots) is not int
        or not 1 <= shots <= 100_000
        or type(seed) is not int
        or not 0 <= seed <= 0xFFFFFFFF
    ):
        raise ValueError("shot_budget_or_seed")
    if not 3 <= len(state) <= 257 or len(state) % 2 == 0:
        raise ValueError("measurement_lattice")
    probabilities = tuple(observation(amplitudes)[0] for amplitudes in state)
    if not math.isclose(math.fsum(probabilities), 1, abs_tol=1e-10, rel_tol=0):
        raise ValueError("unnormalized_measurement")
    selected = random.Random(seed).choices(
        range(len(state)), weights=probabilities, k=shots
    )
    counts = [0] * len(state)
    for i in selected:
        counts[i] += 1
    # Binomial marginal Wilson intervals remain meaningful at zero observed counts.
    z = 1.959963984540054
    scale = z * z / shots
    intervals = []
    for count in counts:
        p = count / shots
        center = (p + scale / 2) / (1 + scale)
        width = z * math.sqrt((p * (1 - p) + scale / 4) / shots) / (1 + scale)
        intervals.append((max(0, center - width), min(1, center + width)))
    return {
        "policy": "independent-final-position-shots",
        "shots": shots,
        "seed": seed,
        "counts": counts,
        "marginalWilson95": intervals,
    }


def decorative(step, position, radius):
    """Decorative brightness. It has no probability or measurement interpretation."""
    return (0.5 + 0.5 * math.cos(0.35 * step + position**2 / max(1, radius))) ** 3
