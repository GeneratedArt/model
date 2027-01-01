"""Numerical fixture driver that calls the fixed Python kernel, without importing py5."""

import runpy
from pathlib import Path
import sys

kernel = runpy.run_path(str(Path(__file__).with_name("portable_kernel.py")))
ops = kernel["mark"].__globals__


def layer(name, inputs, args, random, phase, x, y):
    if name == "centre":
        return [ops["mark"](ops["WIDTH"] / 2, ops["HEIGHT"] / 2, *args)]
    if name == "blend":
        return [mark for part in inputs for mark in part]
    if name == "output":
        return inputs[0]
    if name in {"scatter", "flow"}:
        return ops[name](*args, random, *([phase] if name == "flow" else []))
    if name == "stroke":
        return ops[name](*args)
    if name in {"warp", "transform", "material"}:
        return ops[name](inputs[0], *args)
    if name == "animate":
        return ops[name](inputs[0], *args, phase)
    if name == "pointer":
        return ops["pointer_layer"](inputs[0], *args, x, y)
    raise ValueError("unsupported_probe_operator")


def replay(tokens):
    cases = int(next(tokens))
    for _ in range(cases):
        width, height, frames, seed, count, output, samples = (int(next(tokens)) for _ in range(7))
        ops["WIDTH"], ops["HEIGHT"] = width, height
        steps = []
        for _ in range(count):
            name, stream = next(tokens), next(tokens)
            incoming = [int(next(tokens)) for _ in range(int(next(tokens)))]
            args = [float(next(tokens)) for _ in range(int(next(tokens)))]
            steps.append((name, stream, incoming, args))
        for _ in range(samples):
            frame, x, y = int(next(tokens)), float(next(tokens)), float(next(tokens))
            layers = []
            for name, stream, incoming, arguments in steps:
                layers.append(layer(name, [layers[i] for i in incoming], arguments,
                                    ops["stream"](seed, stream), frame / frames, x, y))
            marks = layers[output]
            row = [str(frame), str(len(marks))]
            for mark in marks:
                row.extend(str(mark[key]) for key in ("x", "y", "z", "radius", "ink", "alpha"))
            print(" ".join(row))
    if next(tokens, None) is not None:
        raise ValueError("unexpected_probe_input")


if __name__ == "__main__":
    replay(iter(sys.stdin.read(100_000).split()))
