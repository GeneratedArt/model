"""Small editable SVG studies with geometry derived from the accepted fixture."""

from math import cos, sin, tau

import movement_study
from run_support import mark_svg


def _frame(body, width=640, height=360):
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" '
        f'viewBox="0 0 {width} {height}"><rect width="{width}" height="{height}" fill="#15242c"/>'
        + "".join(body)
        + "</svg>\n"
    )


def _field(dataset, channel, low, high):
    shape, _, samples = dataset.payload
    rows, cols = shape
    step = min(36, 590 / cols, 300 / rows)
    x0, y0 = (640 - cols * step) / 2, (360 - rows * step) / 2
    body = []
    for i, pixel in enumerate(samples):
        row, col = divmod(i, cols)
        x, y = x0 + col * step, y0 + row * step
        if pixel.value is None:
            body.append(
                f'<path d="M{x + 3:.2f} {y + step - 3:.2f}l{max(0, step - 6):.2f} {-max(0, step - 6):.2f}" stroke="#586b75"/>'
            )
        else:
            ratio = min(1, max(0, (pixel.value[channel] - low) / (high - low)))
            color = "#" + "".join(
                f"{round(a + (b - a) * ratio):02x}"
                for a, b in [(28, 236), (68, 177), (95, 104)]
            )
            body.append(
                f'<rect x="{x:.2f}" y="{y:.2f}" width="{step * 0.95:.2f}" height="{step * 0.95:.2f}" fill="{color}"/>'
            )
    return _frame(body)


def _gesture(dataset):
    body = []
    for trace in movement_study.segments(dataset):
        points = [
            f"{320 + 124 * x:.2f},{175 - 118 * y - 38 * z:.2f}"
            for _, (x, y, z) in trace
        ]
        body.append(
            f'<polyline points="{" ".join(points)}" fill="none" stroke="#73b9b1" stroke-width="2"/>'
        )
        for i, point in enumerate(points):
            x, y = point.split(",")
            body.append(
                f'<circle cx="{x}" cy="{y}" r="{2 + i / 20:.2f}" fill="#f3a978"/>'
            )
    return _frame(body)


def _network(dataset):
    nodes, edges = dataset.payload
    if len(nodes) > 160 or len(edges) > 500:
        return None
    positions = {
        node: (
            320 + 142 * cos(tau * i / len(nodes)),
            180 + 142 * sin(tau * i / len(nodes)),
        )
        for i, node in enumerate(nodes)
    }
    body = []
    for _, a, b, weight in edges:
        x0, y0 = positions[a]
        x1, y1 = positions[b]
        w = min(7, max(0.4, abs(weight) * 3))
        body.append(
            f'<path d="M{x0:.2f} {y0:.2f} Q320 180 {x1:.2f} {y1:.2f}" fill="none" stroke="#76aaa5" stroke-width="{w:.2f}"/>'
        )
    for x, y in positions.values():
        body.append(f'<circle cx="{x:.2f}" cy="{y:.2f}" r="5" fill="#edb592"/>')
    return _frame(body)


def artwork(dataset, channel, limits, controls):
    if dataset.kind == "raster":
        return _field(dataset, channel, *limits)
    if dataset.source.source_class == "motion" and all(
        c.dimension == "length" for c in dataset.channels
    ):
        return _gesture(dataset)
    if dataset.kind == "graph":
        frame = _network(dataset)
        if frame is not None:
            return frame
    return mark_svg(controls)


def spectrogram(dataset, channel):
    import signal_views

    if dataset.kind != "series" or dataset.rate_hz is None or len(dataset.payload) < 16:
        from art_inputs import InputError

        raise InputError("spectrogram_requires_regular_series")
    samples = [
        None if row.sample.value is None else row.sample.value[channel]
        for row in dataset.payload
    ]
    times = [row.at_us for row in dataset.payload]
    window_size = 64 if len(samples) >= 64 else 16
    frames = list(
        signal_views.stft(
            samples, times, dataset.rate_hz, window_size, window_size // 4
        )
    )
    power_ceiling = max(
        (max(frame.power) for frame in frames if frame.power is not None), default=0.0
    )
    bins = window_size // 2 + 1
    dx, dy = 560 / len(frames), 290 / bins
    cells = []
    for i, frame in enumerate(frames):
        x = 40 + i * dx
        if frame.power is None:
            cells.append(
                f'<path d="M{x:.3f} 30v290" stroke="#748493" stroke-dasharray="2 5"/>'
            )
            continue
        for j, power in enumerate(frame.power):
            strength = (power / power_ceiling) ** 0.25 if power_ceiling else 0
            color = "#" + "".join(
                f"{round(a + (b - a) * strength):02x}"
                for a, b in [(25, 240), (46, 170), (59, 99)]
            )
            cells.append(
                f'<rect x="{x:.3f}" y="{320 - (j + 1) * dy:.3f}" width="{dx * 0.95:.3f}" height="{dy * 0.94:.3f}" fill="{color}"/>'
            )
    return _frame(cells)
