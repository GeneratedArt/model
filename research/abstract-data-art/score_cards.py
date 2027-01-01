"""Complementary abstract scores. Renderable controls contain no source text or labels."""

from collections import Counter
import math

from art_inputs import InputError, choice, decode
from abstract_study import complex_phase, fixtures, transitions, tree_depths
from study_render import Mark


def _positions(n):
    return tuple((0.5 + 0.36 * math.cos(i * math.tau / n), 0.5 + 0.36 * math.sin(i * math.tau / n)) for i in range(n))


def graph_marks(dataset):
    if dataset.kind != "graph":
        raise InputError("network_score_kind")
    nodes, edges = dataset.payload
    if not 1 <= len(nodes) <= 64 or not 1 <= len(edges) <= 128:
        raise InputError("network_score_budget")
    positions = dict(zip(nodes, _positions(len(nodes)), strict=True))
    degree = Counter(end for _, a, b, _ in edges for end in (a, b))
    marks = []
    for _, first, second, weight in edges:
        ax, ay = positions[first]
        bx, by = positions[second]
        x, y = (ax + bx) / 2, (ay + by) / 2
        marks.append(Mark(x, y, min(1, abs(weight)), 2 * x - 1,
                          min(1, (degree[first] + degree[second]) / 24)))
    return tuple(marks)


def category_marks(labels):
    states = transitions(labels)
    order = {label: i for i, label in enumerate(dict.fromkeys(labels))}
    if len(order) > 16:
        raise InputError("transition_score_budget")
    n = len(order)
    indexed = sorted((order[a], order[b], count) for (a, b), count in states)
    return tuple(
        Mark((a + 0.5) / n, (b + 0.5) / n, min(1, count / 8), (2 * a + 1) / n - 1)
        for a, b, count in indexed
    ) or (Mark(0.5, 0.5, None),)


def _measurements(dataset):
    kind = dataset.kind
    if kind == "matrix":
        height, width = dataset.payload[0]
        return tuple(
            Mark((i % width + 0.5) / width, (i // width + 0.5) / height,
                 None if cell.value is None else 0.5 + 0.5 * cell.value[0])
            for i, cell in enumerate(dataset.payload[2])
        )
    size = len(dataset.payload)
    marks = []
    for i, item in enumerate(dataset.payload):
        if kind == "events":
            at = item.at_us / max(1, dataset.payload[-1].at_us)
            level = item.sample.value[0]
            y = 0.75 - (i % 5) * 0.11
        else:
            at = (i + 1) / (size + 1)
            level = item.value[0]
            y = (1 + i % 3) / 4
            if kind == "text-features":
                y = 0.62 - min(0.5, item.value[1] / 18)
                level = min(1, level / 12)
        marks.append(Mark(at, y, level, 2 * at - 1))
    return tuple(marks)


def recurrence_marks(dataset):
    values = tuple(item.value[0] for item in dataset.payload)
    if not 8 <= len(values) <= 64:
        raise InputError("recurrence_score_budget")
    row = values[:16]
    return tuple(
        Mark((i + 0.5) / len(row), (j + 0.5) / len(row), 1 - abs(a - b) if abs(a - b) < 0.2 else None,
             (2 * i + 1) / len(row) - 1)
        for i, a in enumerate(row) for j, b in enumerate(row)
    )


def phase_marks():
    marks = []
    for j in range(9):
        for i in range(9):
            x, y = (i - 4) / 4, (j - 4) / 4
            a, b = x * x - y * y, 2 * x * y
            phase = complex_phase(a, b)
            level = None if phase is None else (phase + math.pi) / math.tau
            marks.append(Mark((i + 0.5) / 9, (j + 0.5) / 9, level, x,
                              min(1, math.hypot(a, b) / 2),
                              motion=0 if phase is None else phase / math.pi))
    return tuple(marks)


def hierarchy_marks():
    tree = (("root", "branch-a"), ("root", "branch-b"), ("branch-a", "leaf-a"),
            ("branch-a", "leaf-b"), ("branch-b", "leaf-c"), ("leaf-c", "leaf-d"))
    depths = tree_depths("root", tree)
    groups = Counter(d for _, d in depths)
    order = Counter()
    marks = []
    for _, d in depths:
        order[d] += 1
        x = order[d] / (groups[d] + 1)
        marks.append(Mark(x, (d + 0.5) / 4, (d + 1) / 4, 2 * x - 1))
    return tuple(marks)


def abstract_marks(name):
    entries = fixtures()
    choice(name, set(entries) | {"phase", "hierarchy", "recurrence"}, "abstract_study")
    if name == "phase":
        return phase_marks()
    if name == "hierarchy":
        return hierarchy_marks()
    if name == "recurrence":
        return recurrence_marks(decode(entries["sequence"]))
    dataset = decode(entries[name])
    if name == "network":
        return graph_marks(dataset)
    if name == "categories":
        return category_marks(dataset.payload)
    return _measurements(dataset)
