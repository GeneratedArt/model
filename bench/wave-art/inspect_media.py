"""Decode the original offline container independently of the timeline renderer."""

from fractions import Fraction
import hashlib
import json
import subprocess
import wave

from waves import Refusal


def verify_audio_clock(packets, scale, rate, frames):
    cursor = Fraction(0)
    for packet in packets:
        try:
            pts = int(packet["pts"]) * scale
            duration = int(packet["duration"]) * scale
        except (KeyError, ValueError, TypeError) as error:
            raise Refusal("movie_audio_timestamps") from error
        if pts != cursor or duration <= 0 or (duration * rate).denominator != 1:
            raise Refusal("movie_audio_timestamps")
        cursor += duration
    if cursor != Fraction(frames, rate):
        raise Refusal("movie_audio_duration")
    return len(packets)


def verify_movie(movie, wav, clock, frames, cue, slow_visual, *, geometry_ramp=True):
    def run(program, *args):
        return subprocess.run(
            [program, "-v", "error", *args], check=True, capture_output=True, timeout=30
        ).stdout

    streams = json.loads(run("ffprobe", "-show_streams", "-of", "json", str(movie)))[
        "streams"
    ]
    audio = next(
        (stream for stream in streams if stream["codec_type"] == "audio"), None
    )
    picture = next(
        (stream for stream in streams if stream["codec_type"] == "video"), None
    )
    if (
        len(streams) != 2
        or audio is None
        or picture is None
        or audio.get("codec_name") != "pcm_s16le"
        or int(audio.get("sample_rate", 0)) != clock.rate
    ):
        raise Refusal("movie_tracks")
    raw = run(
        "ffmpeg",
        "-nostdin",
        "-i",
        str(movie),
        "-map",
        "0:a:0",
        "-c:a",
        "pcm_s16le",
        "-f",
        "s16le",
        "pipe:1",
    )
    with wave.open(str(wav), "rb") as source:
        if audio.get("channels") != source.getnchannels() or raw != source.readframes(
            source.getnframes()
        ):
            raise Refusal("movie_pcm_mismatch")
    video = json.loads(
        run(
            "ffprobe",
            "-select_streams",
            "v:0",
            "-show_frames",
            "-show_entries",
            "frame=best_effort_timestamp",
            "-of",
            "json",
            str(movie),
        )
    )["frames"]
    if len(video) != clock.frames_for(frames):
        raise Refusal("movie_frame_count")
    scale = Fraction(picture["time_base"])
    times = [int(frame["best_effort_timestamp"]) * scale for frame in video]
    if times != [
        Fraction(i * clock.denominator, clock.numerator) for i in range(len(times))
    ]:
        raise Refusal("movie_timestamps")
    audio_packets = json.loads(
        run(
            "ffprobe",
            "-select_streams",
            "a:0",
            "-show_packets",
            "-show_entries",
            "packet=pts,duration",
            "-of",
            "json",
            str(movie),
        )
    )["packets"]
    audio_count = verify_audio_clock(
        audio_packets, Fraction(audio["time_base"]), clock.rate, frames
    )
    at = next((i for i in range(len(times)) if clock.sample(i) >= cue), None)
    ratio_frame = next(
        (i for i in range(len(times)) if clock.sample(i) // slow_visual >= cue), None
    )
    return {
        "videoFrames": len(times),
        "pcmSampleFrames": len(raw) // (2 * audio["channels"]),
        "pcmByteIdentity": True,
        "videoTimeBase": str(scale),
        "audioTimeBase": audio["time_base"],
        "audioPacketsOnSampleClock": audio_count,
        "sha256": _digest(movie),
        "firstDisplayFrameAtAudioCue": at,
        "firstDisplaySampleAtAudioCue": None if at is None else clock.sample(at),
        "audioCueDisplayDelaySamples": None if at is None else clock.sample(at) - cue,
        "firstRatioChangeFrame": ratio_frame if geometry_ramp else None,
    }


def _digest(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()
