"""Original abstract datasets. Text contributes lengths and spacing only."""

from collections import Counter
import math
import re

from art_inputs import InputError
from fixture_inputs import reading, source


def text_shape(text):
    if not isinstance(text, str) or not text or len(text) > 4096:
        raise InputError("text_fixture_bounds")
    spans = list(re.finditer(r"[^\W_]+", text, re.UNICODE))
    if not spans:
        raise InputError("no_tokens")
    return tuple(
        (len(m.group()), m.start() - (spans[i - 1].end() if i else 0))
        for i, m in enumerate(spans)
    )


def transitions(categories):
    if not 1 <= len(categories) <= 16_384 or len(set(categories)) > 256:
        raise InputError("category_budget")
    return tuple(sorted(Counter(zip(categories, categories[1:])).items()))


def tree_depths(root, edges):
    if len(edges) > 4096:
        raise InputError("tree_budget")
    members = {root}
    children = {}
    incoming = set()
    for parent, child in edges:
        if child in incoming or child == root:
            raise InputError("not_tree")
        incoming.add(child)
        members.update((parent, child))
        children.setdefault(parent, []).append(child)
    depths = {root: 0}
    stack = [root]
    while stack:
        node = stack.pop()
        for child in children.get(node, []):
            if child in depths:
                raise InputError("not_tree")
            depths[child] = depths[node] + 1
            stack.append(child)
    if members != set(depths):
        raise InputError("not_tree")
    return tuple(sorted(depths.items()))


def complex_phase(real, imaginary):
    return None if real == 0 and imaginary == 0 else math.atan2(imaginary, real)


def fixtures():
    graph = {
        "nodes": [f"node-{i}" for i in range(12)],
        "edges": [
            {
                "id": f"edge-{i}",
                "from": f"node-{i}",
                "to": f"node-{(i * 5 + 3) % 12}",
                "weight": (i % 5 + 1) / 5,
            }
            for i in range(12)
        ],
    }
    text = "Paleness folds slowly.   A bright corner counts its own return."
    categories = ["curve", "line", "square", "line", "curve", "curve", "square"]
    events = [
        {"atUs": i * i * 1000, "arrivedUs": i * i * 1000 + 25, **reading((i % 5) / 5)}
        for i in range(16)
    ]
    seed = 314159
    seq = []
    for i in range(48):
        seed = (1664525 * seed + 1013904223) % 2**32
        seq.append(reading(seed / 2**32))
    shape = (8, 8)
    matrix = [
        reading(math.cos((x - y) * 0.5))
        for y in range(shape[0])
        for x in range(shape[1])
    ]
    return {
        "network": source("graph", "network", "1", graph),
        "type-score": source(
            "text-features",
            "type-score",
            ("1", "1"),
            [reading(x) for x in text_shape(text)],
        ),
        "categories": source("categories", "categories", "1", categories),
        "event-score": source("events", "event-score", "1", events),
        "sequence": source("sequence", "sequence", "1", seq),
        "matrix": source(
            "matrix",
            "matrix",
            "1",
            {"shape": list(shape), "axisUnits": ["1", "1"], "cells": matrix},
        ),
    }
