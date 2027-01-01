"""Select bounded built-in mathematical art studies by stable method identifiers."""

from importlib import import_module
from pathlib import Path
import sys

BENCH = Path(__file__).resolve().parents[2]
for owner in (
    "fractal-space",
    "attractor-drawing",
    "nonperiodic-design",
    "living-patterns",
):
    sys.path.insert(0, str(BENCH / owner / "src"))

fractal = import_module("fractal_space")
attractor = import_module("attractor_art")
geometric = import_module("nonperiodic_design")
living = import_module("living_patterns")

_METHODS = {
    "complex-escape": (
        "Quadratic and higher-power Mandelbrot or Julia orbit",
        fractal.orbit,
    ),
    "quaternion-section": ("Finite-cap quaternion Julia slice", fractal.slice_escape),
    "quaternion-ray-sample": (
        "Finite ray observations through a slice",
        fractal.ray_preview,
    ),
    "fractal-flame": (
        "Seeded weighted variations and density",
        attractor.flame_density,
    ),
    "henon": ("Bounded Hénon point trace", attractor.henon),
    "lorenz": ("Fixed-step Lorenz trace", attractor.lorenz),
    "trajectory-ribbon": (
        "Transported normal frame from an ordered trajectory",
        attractor.ribbon,
    ),
    "ammann-beenker": (
        "Four-space cut and project into an octagonal window",
        geometric.ammann_beenker,
    ),
    "penrose": (
        "Recursive Robinson triangle subdivision and paired rhombs",
        geometric.penrose,
    ),
    "hyperbolic-disk": (
        "Bounded geodesic reflections in the Poincaré disk",
        geometric.hyperbolic_disk,
    ),
    "recursive-branches": (
        "Binary geometric branching with stable branch paths",
        geometric.recursive_branches,
    ),
    "gray-scott": ("Two-channel reaction and diffusion", living.reaction),
    "continuous-automaton": (
        "Normalized annular convolution with bounded growth",
        living.lenia_step,
    ),
    "advected-pigment": (
        "Prescribed-velocity semi-Lagrangian dye update",
        living.advect,
    ),
}


def catalog():
    return tuple(
        {"version": 1, "id": key, "method": description}
        for key, (description, _) in _METHODS.items()
    )


def study(method):
    if method not in _METHODS:
        raise ValueError("unknown_art_method")
    return _METHODS[method][1]
