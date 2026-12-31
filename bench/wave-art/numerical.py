"""Independent PCM decode, spectra and onset measurements for original fixtures."""

from array import array
import hashlib
import math
import sys
import wave

from waves import Refusal


def decode(path):
    with wave.open(str(path), "rb") as stream:
        rate, layout, frames = (
            stream.getframerate(),
            stream.getnchannels(),
            stream.getnframes(),
        )
        if (
            rate not in {44_100, 48_000}
            or layout not in {1, 2}
            or not 1 <= frames <= rate * 30
            or stream.getsampwidth() != 2
        ):
            raise Refusal("pcm_format")
        samples = array("h", stream.readframes(frames))
        if sys.byteorder != "little":
            samples.byteswap()
        if len(samples) != frames * layout:
            raise Refusal("pcm_length")
    return rate, layout, frames, samples


def spectral(samples, frequency, rate):
    if (
        not samples
        or len(samples) > 192_000
        or not math.isfinite(frequency)
        or not 0 <= frequency < rate / 2
    ):
        raise Refusal("spectral_budget")
    omega = math.tau * frequency / rate
    sine = sum(v * math.sin(omega * i) for i, v in enumerate(samples))
    cosine = sum(v * math.cos(omega * i) for i, v in enumerate(samples))
    return 2 * math.hypot(sine, cosine) / (32767 * len(samples))


def inspect(path):
    rate, layout, frames, samples = decode(path)
    channels = [samples[i::layout] for i in range(layout)]
    with path.open("rb") as file:
        digest = hashlib.file_digest(file, "sha256").hexdigest()
    return {
        "sampleRate": rate,
        "frames": frames,
        "channels": layout,
        "peak": [max(map(abs, ch)) / 32767 for ch in channels],
        "dcMean": [sum(ch) / (32767 * frames) for ch in channels],
        "pcmClippingCount": [sum(abs(v) >= 32767 for v in ch) for ch in channels],
        "endpoints": [[ch[0], ch[-1]] for ch in channels],
        "sha256": digest,
    }
