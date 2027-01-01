"""Small editable studies and original non-musical offline parameter sounds."""

from array import array
from dataclasses import dataclass
from math import cos, pi, sin, sqrt
from random import Random
import sys
import wave

from art_inputs import InputError, choice, closed, integer, number

RATE = 16_000
PALETTES = {
    "lagoon": ("#13252d", "#78cdb9", "#f7b981"),
    "amber": ("#251d2a", "#f2aa66", "#c5a5f2"),
    "ice": ("#182539", "#9edbf1", "#f3a5bb"),
}


@dataclass(frozen=True)
class Mark:
    x: float
    y: float
    level: float | None
    pan: float = 0
    texture: float = 0
    note: bool = True
    motion: float = 0


@dataclass(frozen=True)
class Style:
    palette: str = "lagoon"
    step_ms: int = 120
    size: float = 1.0
    ink: float = 0.8
    sound: bool = False


def parse_style(raw):
    obj = closed(raw, "version palette stepMs size ink sound")
    integer(obj["version"], 1, 1)
    if type(obj["sound"]) is not bool:
        raise InputError("style_sound")
    palette = choice(obj["palette"], PALETTES, "style_palette")
    step = integer(obj["stepMs"], 80, 160)
    size, ink = number(obj["size"], 1), number(obj["ink"], 1)
    if not 0.25 <= size or not 0 <= ink:
        raise InputError("style_range")
    return Style(palette, step, size, ink, obj["sound"])


def mark_plate(marks, style):
    _validate(marks)
    background, ink, gap = PALETTES[style.palette]
    body = [f'<rect width="720" height="420" fill="{background}"/>']
    for slot, mark in enumerate(marks):
        x, y = 52 + mark.x * 616, 42 + mark.y * 336
        if mark.level is None:
            shape = f'<path d="M{x - 5:.2f} {y:.2f}h10" stroke="{gap}" stroke-dasharray="2 2"/>'
        else:
            radius = (2 + 11 * mark.level) * style.size
            tilt = 8 * mark.motion
            shape = (
                f'<ellipse cx="{x:.2f}" cy="{y:.2f}" rx="{radius:.2f}" '
                f'ry="{radius * (0.42 + 0.48 * mark.texture):.2f}" '
                f'transform="rotate({tilt:.2f} {x:.2f} {y:.2f})" '
                f'fill="{ink}" fill-opacity="{style.ink:.2f}"/>'
            )
        body.append(f'<g data-slot="{slot}">{shape}</g>')
    return '<svg xmlns="http://www.w3.org/2000/svg" width="720" height="420" viewBox="0 0 720 420">\n' + "\n".join(body) + "\n</svg>\n"


def _validate(marks):
    if not 1 <= len(marks) <= 256:
        raise InputError("study_mark_budget")
    for mark in marks:
        if not (0 <= number(mark.x, 1) <= 1 and 0 <= number(mark.y, 1) <= 1):
            raise InputError("study_position")
        if mark.level is not None and not 0 <= number(mark.level, 1) <= 1:
            raise InputError("study_level")
        if not 0 <= number(mark.texture, 1) <= 1:
            raise InputError("study_texture")
        number(mark.pan, 1)
        number(mark.motion, 5)


def write_sound(target, marks, style):
    """Fixed slots keep both edit locality and audio timing independent of drawing."""
    _validate(marks)
    step = RATE * style.step_ms // 1_000
    pcm = array("h", [0]) * (2 * step * len(marks))
    burst = RATE * 62 // 1000
    for slot, mark in enumerate(marks):
        if not style.sound or mark.level is None or not mark.note:
            continue
        oscillator = 96 + 280 * mark.level
        left, right = sqrt((1 - mark.pan) / 2), sqrt((1 + mark.pan) / 2)
        rng = Random(23_178 + 6_121 * slot)
        for i in range(burst):
            phase = i / burst
            envelope = sin(pi * phase) ** 2 * (1 - 0.75 * phase)
            tone = sin(2 * pi * oscillator * i / RATE)
            noise = rng.uniform(-1, 1)
            raw = 32767 * 0.26 * envelope * (tone * (1 - mark.texture) + noise * mark.texture)
            start = 2 * (slot * step + i)
            pcm[start] = round(left * raw)
            pcm[start + 1] = round(right * raw)
    if sys.byteorder == "big":
        pcm.byteswap()
    with wave.open(target, "wb") as file:
        file.setparams((2, 2, RATE, step * len(marks), "NONE", "not compressed"))
        file.writeframes(pcm.tobytes())
    return {
        "kind": "parameter-synthesis",
        "sampleRateHz": RATE,
        "clockSamplesPerSlot": step,
        "frameCount": step * len(marks),
        "audibleSlots": sum(style.sound and m.level is not None and m.note for m in marks),
    }
