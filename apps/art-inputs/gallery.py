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


def _field(dataset, controls):
    shape, _, _ = dataset.payload
    rows, cols = shape
    step = min(36, 590 / cols, 300 / rows)
    x0, y0 = (640 - cols * step) / 2, (360 - rows * step) / 2
    body = []
    for i, pixel in enumerate(controls):
        row, col = divmod(i, cols)
        x, y = x0 + col * step, y0 + row * step
        if pixel.value is None:
            body.append(
                f'<path data-cue-index="{i}" d="M{x + 3:.2f} {y + step - 3:.2f}l{max(0, step - 6):.2f} {-max(0, step - 6):.2f}" stroke="#586b75"/>'
            )
        else:
            ratio = min(1, max(0, pixel.value))
            color = "#" + "".join(
                f"{round(a + (b - a) * ratio):02x}"
                for a, b in [(28, 236), (68, 177), (95, 104)]
            )
            body.append(
                f'<rect data-cue-index="{i}" x="{x:.2f}" y="{y:.2f}" width="{step * 0.95:.2f}" height="{step * 0.95:.2f}" fill="{color}"/>'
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


def _geo(dataset, controls):
    from file_adapters import LOCAL_EXTENT_M

    body = []
    for i, ((_, (x, y, _), _), point) in enumerate(zip(dataset.payload, controls)):
        cx = 320 + x * 280 / LOCAL_EXTENT_M
        cy = 180 - y * 140 / LOCAL_EXTENT_M
        if point.value is None:
            body.append(f'<path data-cue-index="{i}" d="M{cx - 3:.2f} {cy:.2f}h6" stroke="#718890"/>')
        else:
            body.append(f'<circle data-cue-index="{i}" cx="{cx:.2f}" cy="{cy:.2f}" r="{2 + 8 * point.value:.2f}" fill="#70ddc9"/>')
    return _frame(body)


def artwork(dataset, controls, *, static=False, use_mapping=False):
    if dataset.kind == "raster":
        return _field(dataset, controls)
    if dataset.presentation == "local-east-north-metres":
        return _geo(dataset, controls)
    if static or use_mapping:
        return mark_svg(controls)
    if dataset.source.source_class == "motion" and all(
        c.dimension == "length" for c in dataset.channels
    ):
        return _gesture(dataset)
    if dataset.kind == "graph":
        frame = _network(dataset)
        if frame is not None:
            return frame
    return mark_svg(controls)


def spectral_frames(dataset, channel):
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
    return tuple(
        frame for batch in signal_views.stft_batches(
            samples, times, dataset.rate_hz, window_size, window_size // 4, remove_dc=True
        ) for frame in batch
    )


def spectrogram(frames, *, ceiling=None):
    from art_inputs import InputError, number

    if ceiling is None:
        power_ceiling = max(
            (max(frame.power) for frame in frames if frame.power is not None), default=0.0
        )
    else:
        power_ceiling = number(ceiling)
        if power_ceiling <= 0:
            raise InputError("spectral_ceiling")
    bins = max((len(frame.power) for frame in frames if frame.power is not None), default=1)
    dx, dy = 560 / len(frames), 290 / bins
    cells = []
    for i, frame in enumerate(frames):
        x = 40 + i * dx
        trace = f'data-window-index="{i}" data-start-us="{frame.start_us}" data-end-us="{frame.end_us}"'
        if frame.power is None:
            cells.append(
                f'<path {trace} d="M{x:.3f} 30v290" stroke="#748493" stroke-dasharray="2 5"/>'
            )
            continue
        for j, power in enumerate(frame.power):
            strength = min(1.0, power / power_ceiling) ** 0.25 if power_ceiling else 0
            color = "#" + "".join(
                f"{round(a + (b - a) * strength):02x}"
                for a, b in [(25, 240), (46, 170), (59, 99)]
            )
            cells.append(
                f'<rect {trace} data-bin="{j}" x="{x:.3f}" y="{320 - (j + 1) * dy:.3f}" width="{dx * 0.95:.3f}" height="{dy * 0.94:.3f}" fill="{color}"/>'
            )
    return _frame(cells)


def radial_recurrence(dataset, channel, threshold):
    """Draw matching sample pairs on a fixed radial/ordinal layout."""
    from art_inputs import InputError
    import signal_views

    if dataset.kind != "series" or not 1 <= len(dataset.payload) <= 256:
        raise InputError("recurrence_view_bounds")
    values = [None if row.sample.value is None else row.sample.value[channel] for row in dataset.payload]
    similarities = signal_views.recurrence(values, threshold)
    count = len(values)
    body = []
    for i, row in enumerate(similarities):
        a = i * tau / count
        for j in range(i):
            if row[j]:
                r = 30 + 128 * j / count
                body.append(
                    f'<circle data-source-a="{i}" data-source-b="{j}" '
                    f'cx="{320 + r * cos(a):.2f}" cy="{180 + r * sin(a):.2f}" '
                    'r="1.25" fill="#70ddc9"/>'
                )
        if row[i] is None:
            body.append(
                f'<circle data-source-a="{i}" cx="{320 + 160 * cos(a):.2f}" '
                f'cy="{180 + 160 * sin(a):.2f}" r="2" fill="#ee9463"/>'
            )
    return _frame(body)
