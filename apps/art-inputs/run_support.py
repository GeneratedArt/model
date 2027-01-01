"""Editable regular source score artwork."""


def mark_svg(points):
    step = 570 / max(1, len(points))
    elements = []
    for i, p in enumerate(points):
        x = 35 + i * step
        if p.value is None:
            elements.append(
                f'<path data-cue-index="{i}" d="M{x:.2f} 156v30" stroke="#718890" stroke-dasharray="3 4"/>'
            )
        else:
            y = 172 - 122 * p.value
            color = "#ee9463" if p.status == "stale" else "#70ddc9"
            elements.append(
                f'<path data-cue-index="{i}" d="M{x:.2f} 178V{y:.2f}" stroke="{color}" stroke-width="{min(7, step * 0.6):.2f}" stroke-linecap="round"/>'
            )
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="210" viewBox="0 0 640 210">'
        '<rect width="640" height="210" fill="#172933"/><path d="M25 181H615" stroke="#47606a"/>'
        + "".join(elements)
        + "</svg>\n"
    )
