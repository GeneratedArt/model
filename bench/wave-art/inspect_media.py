"""Decode the original offline container independently of the timeline renderer."""

from fractions import Fraction
import hashlib
import json
import subprocess
import wave

from waves import Refusal


def verify_movie(movie, wav, clock, frames, cue, slow_visual):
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
        "sha256": _digest(movie),
        "firstDisplayFrameAtAudioCue": at,
        "firstDisplaySampleAtAudioCue": None if at is None else clock.sample(at),
        "audioCueDisplayDelaySamples": None if at is None else clock.sample(at) - cue,
        "firstRatioChangeFrame": ratio_frame,
    }


def _digest(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()
