"""Reproducible, bounded time-frequency features for synthetic observations."""

from bisect import bisect_left
import cmath
import math
from dataclasses import dataclass

from art_inputs import InputError, integer, number

MAX_SIGNAL = 65_536
MAX_WORK = 1_048_576


@dataclass(frozen=True)
class Spectrum:
    center_us: int
    start_us: int
    end_us: int
    bin_hz: float
    power: tuple[float, ...] | None
    status: str


def _series(values, times, hz):
    if not 1 <= len(values) <= MAX_SIGNAL or len(values) != len(times):
        raise InputError("signal_count")
    hz = number(hz, 192_000)
    if hz <= 0:
        raise InputError("sample_rate")
    start = integer(times[0])
    for i, t in enumerate(times):
        if abs(integer(t) - start - i * 1_000_000 / hz) > 1:
            raise InputError("irregular_sampling_requires_resampling")
        if i and t <= times[i - 1]:
            raise InputError("duplicate_signal_time")
    return hz, tuple(None if v is None else number(v, 1e6) for v in values)


def fft(values):
    n = len(values)
    if not 2 <= n <= 2048 or n & (n - 1):
        raise InputError("fft_size")
    data = [complex(number(x, 2e6)) for x in values]
    j = 0
    for i in range(1, n):
        bit = n // 2
        while j & bit:
            j ^= bit
            bit //= 2
        j ^= bit
        if i < j:
            data[i], data[j] = data[j], data[i]
    size = 2
    while size <= n:
        step = cmath.exp(-2j * math.pi / size)
        for start in range(0, n, size):
            factor = 1
            for i in range(start, start + size // 2):
                left, right = data[i], factor * data[i + size // 2]
                data[i], data[i + size // 2] = left + right, left - right
                factor *= step
        size *= 2
    return tuple(data)


def _spectral_setup(values, times_us, hz, window, stride, taper):
    hz, samples = _series(values, times_us, hz)
    window = integer(window, 4, 2048)
    stride = integer(stride, 1, window)
    if window & (window - 1) or window > len(samples) or taper not in {"hann", "rectangular"}:
        raise InputError("spectral_window")
    weights = tuple(
        0.5 - 0.5 * math.cos(2 * math.pi * i / window) if taper == "hann" else 1.0
        for i in range(window)
    )
    return hz, samples, weights, range(0, len(samples) - window + 1, stride)


def _spectral_frames(samples, times_us, hz, weights, frames, remove_dc):
    window = len(weights)
    normalizer = sum(weights) ** 2
    for start in frames:
        end = start + window - 1
        segment = samples[start:end + 1]
        power = None
        if None not in segment:
            dc = math.fsum(segment) / window if remove_dc else 0.0
            bins = fft(tuple((s - dc) * w for s, w in zip(segment, weights)))
            power = tuple(abs(v) ** 2 / normalizer for v in bins[:window // 2 + 1])
        yield Spectrum(
            (times_us[start] + times_us[end]) // 2,
            times_us[start],
            times_us[end],
            hz / window,
            power,
            "missing-window" if power is None else "measured-fixture",
        )


def stft(values, times_us, hz, window, stride, *, taper="hann", remove_dc=False):
    hz, samples, weights, frames = _spectral_setup(values, times_us, hz, window, stride, taper)
    if len(frames) * window * (window.bit_length() - 1) > MAX_WORK:
        raise InputError("spectral_work_limit")
    yield from _spectral_frames(samples, times_us, hz, weights, frames, remove_dc)


def stft_batches(values, times_us, hz, window, stride, *, frames_per_batch=64, taper="hann", remove_dc=False):
    """Yield bounded result batches on the same global frame lattice as stft."""
    count = integer(frames_per_batch, 1, 128)
    hz, samples, weights, frames = _spectral_setup(values, times_us, hz, window, stride, taper)
    frame_work = window * (window.bit_length() - 1)
    if count * frame_work > MAX_WORK or len(frames) * frame_work > 8 * MAX_WORK:
        raise InputError("spectral_work_limit")
    for start in range(0, len(frames), count):
        yield tuple(_spectral_frames(samples, times_us, hz, weights, frames[start:start + count], remove_dc))


@dataclass(frozen=True)
class Resampled:
    at_us: int
    value: float | None
    uncertainty: float | None
    support: tuple[int, ...]
    status: str


def interpolate_regular(values, errors, times_us, start_us, step_us, count, *, max_gap_us, mode="linear"):
    """Interpolate to a denser grid. Decimation must use a separate anti-aliasing stage."""
    if not 2 <= len(values) <= MAX_SIGNAL or len(values) != len(errors) or len(values) != len(times_us):
        raise InputError("signal_count")
    times = tuple(integer(t) for t in times_us)
    if any(a >= b for a, b in zip(times, times[1:])):
        raise InputError("time_order")
    start = integer(start_us)
    step = integer(step_us, 1)
    stop_count = integer(count, 1, MAX_SIGNAL)
    integer(start + step * (stop_count - 1))
    max_gap = integer(max_gap_us, 1)
    if step > min(b - a for a, b in zip(times, times[1:])):
        raise InputError("downsample_requires_filter")
    if mode not in {"linear", "direction"}:
        raise InputError("resample_mode")
    clean = tuple(None if v is None else number(v, 1e6) for v in values)
    uncertainty = tuple(None if u is None else number(u, 1e6) for u in errors)
    if any((v is None and u is not None) or (u is not None and u < 0) for v, u in zip(clean, uncertainty)):
        raise InputError("invalid_resample_uncertainty")
    for i in range(stop_count):
        at = start + i * step
        right = bisect_left(times, at)
        if right < len(times) and times[right] == at:
            value = clean[right]
            yield Resampled(at, value, uncertainty[right], (right,), "missing" if value is None else "observed")
            continue
        if not 0 < right < len(times):
            yield Resampled(at, None, None, (), "outside-valid-region")
            continue
        left = right - 1
        span = times[right] - times[left]
        support = (left, right)
        if span > max_gap or clean[left] is None or clean[right] is None:
            yield Resampled(at, None, None, support, "missing")
            continue
        fraction = (at - times[left]) / span
        if mode == "direction":
            from art_mapping import direction

            value = direction(clean[left], clean[right], fraction)
            # Direction error near cancellation needs a circular uncertainty model.
            error = None
        else:
            value = (1 - fraction) * clean[left] + fraction * clean[right]
            error = (
                None if uncertainty[left] is None or uncertainty[right] is None
                else (1 - fraction) * uncertainty[left] + fraction * uncertainty[right]
            )
        yield Resampled(at, value, error, support, "ambiguous-direction" if value is None else "estimated")



@dataclass(frozen=True)
class SpectralCue:
    start_us: int
    center_us: int
    available_us: int
    source_peak_hz: float | None
    resolution_hz: float
    mapped_hz: float | None
    status: str


def spectral_cues(frames, octaves):
    """Map peaks from a mean-removed spectrum with disclosed octave scaling."""
    shift = integer(octaves, 0, 5)
    for frame in frames:
        last = 0 if frame.power is None else len(frame.power) - 1
        # The Nyquist bin and DC don't describe an independently resolvable peak.
        peak = max(range(1, last), key=lambda k: frame.power[k], default=0)
        if peak and frame.power[peak] <= 1e-14:
            peak = 0
        hz = peak * frame.bin_hz if peak else None
        yield SpectralCue(
            frame.start_us, frame.center_us, frame.end_us,
            hz, frame.bin_hz, None if hz is None else hz * (2 ** shift),
            frame.status if frame.power is None else "no-peak" if hz is None else "derived-peak",
        )

def window_summary(values, window, stride):
    window = integer(window, 1, 2048)
    stride = integer(stride, 1, window)
    if len(values) > MAX_SIGNAL or len(values) * window // stride > MAX_WORK:
        raise InputError("summary_work_limit")
    result = []
    for i in range(0, len(values) - window + 1, stride):
        v = tuple(number(x, 1e6) for x in values[i : i + window] if x is not None)
        result.append(
            (
                i,
                len(v) / window,
                None if len(v) != window else (sum(v) / window, max(abs(x) for x in v)),
            )
        )
    return tuple(result)


def autocorrelation(values, max_lag):
    max_lag = integer(max_lag, 0, MAX_SIGNAL)
    if (
        len(values) > MAX_SIGNAL
        or max_lag >= len(values)
        or len(values) * (max_lag + 1) > MAX_WORK
    ):
        raise InputError("correlation_work_limit")
    clean = tuple(x if x is None else number(x, 1e6) for x in values)
    observed = [x for x in clean if x is not None]
    if not observed:
        return tuple((lag, 0, None) for lag in range(max_lag + 1))
    mean = sum(observed) / len(observed)
    var = sum((x - mean) ** 2 for x in observed) / len(observed)
    result = []
    for lag in range(max_lag + 1):
        pairs = [
            (a, b)
            for a, b in zip(clean, clean[lag:])
            if a is not None and b is not None
        ]
        result.append(
            (
                lag,
                len(pairs),
                None
                if not pairs or var == 0
                else sum((a - mean) * (b - mean) for a, b in pairs)
                / (len(pairs) * var),
            )
        )
    return tuple(result)


def wavelet(values, times_us, hz, scales, stride):
    hz, samples = _series(values, times_us, hz)
    stride = integer(stride, 1, 128)
    if not 1 <= len(scales) <= 16:
        raise InputError("wavelet_scales")
    scales = tuple(integer(s, 2, 64) for s in scales)
    centers = range(0, len(samples), stride)
    if len(centers) * sum(8 * s + 1 for s in scales) > MAX_WORK:
        raise InputError("wavelet_work_limit")
    for scale in scales:
        radius = 4 * scale
        # Mexican-hat real CWT, zero-mean finite kernel. No padding or fabricated samples.
        raw = tuple(
            (1 - (x / scale) ** 2)
            * math.exp(-0.5 * (x / scale) ** 2)
            / math.sqrt(scale)
            for x in range(-radius, radius + 1)
        )
        bias = sum(raw) / len(raw)
        taps = tuple(x - bias for x in raw)
        row = []
        for i in centers:
            segment = (
                samples[i - radius : i + radius + 1]
                if radius <= i < len(samples) - radius
                else ()
            )
            value = (
                sum(x * w for x, w in zip(segment, taps))
                if segment and None not in segment
                else None
            )
            state = (
                "outside-valid-region"
                if not segment
                else "missing-window"
                if value is None
                else "observed"
            )
            row.append((times_us[i], value, state))
        # Pseudo-frequency based on the analytic frequency of this wavelet, for inspection only.
        yield scale, hz * math.sqrt(2) / (2 * math.pi * scale), tuple(row)


def recurrence(values, threshold):
    if len(values) > 1024:
        raise InputError("recurrence_work_limit")
    threshold = number(threshold)
    if threshold < 0:
        raise InputError("invalid_threshold")
    clean = tuple(None if x is None else number(x, 1e6) for x in values)
    return tuple(
        tuple(
            None if a is None or b is None else abs(a - b) <= threshold for b in clean
        )
        for a in clean
    )


def chirp(count=512, hz=256):
    count = integer(count, 64, MAX_SIGNAL)
    hz = integer(hz, 128, 4096)
    return tuple(
        math.sin(2 * math.pi * (9 * i / hz + 8 * (i / hz) ** 2))
        * (0.2 + 0.8 * (i > count // 3))
        for i in range(count)
    )
