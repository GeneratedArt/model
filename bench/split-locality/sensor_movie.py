"""Check an edited fixture tile against independently decoded RGB movies."""

import argparse
import json
from pathlib import Path
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "apps/art-inputs"))
from bootstrap import connect

connect()

from art_inputs import InputError

WIDTH, HEIGHT = 384, 216
TILE_W, TILE_H = 96, 108
FRAME_BYTES = WIDTH * HEIGHT * 3


def compare(before, after, count, tile):
    if (type(count) is not int or not 1 <= count <= 180 or type(tile) is not int or not 0 <= tile < 8
        or len(before) != FRAME_BYTES * count or len(after) != len(before)):
        raise InputError("sensor_comparison_bounds")
    x, y = tile % 4 * TILE_W, tile // 4 * TILE_H
    changed = []
    outside = 0
    for frame in range(count):
        edited = False
        for row in range(HEIGHT):
            offset = frame * FRAME_BYTES + row * WIDTH * 3
            a = before[offset:offset + WIDTH * 3]
            b = after[offset:offset + WIDTH * 3]
            if a == b:
                continue
            if not y <= row < y + TILE_H:
                outside += 1
                continue
            left, right = x * 3, (x + TILE_W) * 3
            if a[:left] != b[:left] or a[right:] != b[right:]:
                outside += 1
            if a[left:right] != b[left:right]:
                edited = True
        if edited:
            changed.append(frame)
    return {
        "version": 1, "evidenceClass": "synthetic", "tile": tile, "framesCompared": count,
        "changedFrames": changed, "differingRowsOutsideTile": outside,
        "pass": bool(changed) and outside == 0,
    }


def decoded(movie):
    def run(*cmd):
        return subprocess.run(cmd, check=True, capture_output=True, timeout=30).stdout

    video = json.loads(run(
        "ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
        "stream=width,height,nb_frames,avg_frame_rate", "-of", "json", str(movie),
    ))["streams"]
    if len(video) != 1 or (video[0]["width"], video[0]["height"], video[0]["avg_frame_rate"]) != (WIDTH, HEIGHT, "30000/1001"):
        raise InputError("sensor_comparison_format")
    count = int(video[0]["nb_frames"])
    if not 1 <= count <= 180:
        raise InputError("sensor_comparison_bounds")
    return count, run(
        "ffmpeg", "-v", "error", "-nostdin", "-i", str(movie), "-map", "0:v:0",
        "-frames:v", str(count + 1), "-pix_fmt", "rgb24", "-f", "rawvideo", "-",
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("original", type=Path)
    parser.add_argument("edited", type=Path)
    parser.add_argument("--tile", required=True, type=int)
    args = parser.parse_args()
    try:
        count, initial = decoded(args.original)
        edited_count, edited = decoded(args.edited)
        if count != edited_count:
            raise InputError("sensor_comparison_frame_count")
        result = compare(initial, edited, count, args.tile)
    except (InputError, OSError, subprocess.SubprocessError, KeyError, ValueError):
        parser.exit(2, "sensor_movie_comparison_refused\n")
    print(json.dumps(result, sort_keys=True))
    return 0 if result["pass"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
