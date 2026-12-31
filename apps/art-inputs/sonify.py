"""Original, non-musical fixture cues rendered as bounded damped sine bursts."""

import array
import math
import sys
import wave

from art_inputs import InputError

RATE = 16_000
MAX_SECONDS = 12


def write_cues(target, points, *, scale_num=1, scale_den=1):
    if (
        not points
        or len(points) > 512
        or type(scale_num) is not int
        or type(scale_den) is not int
        or not 1 <= scale_num <= 1000
        or not 1 <= scale_den <= 1_000_000
    ):
        raise InputError("cue_bounds")
    first = points[0].at_us
    onsets = [
        (p.at_us - first) * RATE * scale_num // (1_000_000 * scale_den) for p in points
    ]
    if min(onsets) < 0 or max(onsets) + RATE // 16 > RATE * MAX_SECONDS:
        raise InputError("cue_duration_limit")
    body = [0.0] * (max(onsets) + RATE // 16)
    burst = RATE // 20
    for p, start in zip(points, onsets):
        if p.value is None:
            continue
        if not RATE / 400 <= p.value <= RATE / 4:
            raise InputError("cue_frequency")
        for i in range(burst):
            envelope = math.sin(math.pi * i / burst) ** 2
            body[start + i] += 0.2 * envelope * math.sin(math.tau * p.value * i / RATE)
    pcm = array.array("h", (round(32767 * min(0.95, max(-0.95, x))) for x in body))
    if sys.byteorder != "little":
        pcm.byteswap()
    with wave.open(target, "wb") as file:
        file.setparams((1, 2, RATE, len(body), "NONE", "not compressed"))
        file.writeframes(pcm.tobytes())
    return {
        "sampleRateHz": RATE,
        "sampleCount": len(body),
        "timeScale": [scale_num, scale_den],
        "kind": "parameter-mapping",
        "onsets": sum(p.value is not None for p in points),
    }
