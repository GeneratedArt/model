"""Bounded offline projection of an original still life and gesture trace."""

from dataclasses import dataclass, replace
from math import hypot, sin, tau

from abstraction import MODES, OBJECTS, plan
from form_grammar import Primitive, Refusal, bounded, svg

STUDIES = MODES + ("color-field", "serial", "camera", "trail")
TRACE = (
    (0, 0),
    (0.13, -0.5),
    (0.26, 0.3),
    (0.43, -1),
    (0.65, 0.7),
    (0.84, -0.17),
    (1, 0.27),
)
STATIC = frozenset({"contour", "facets", "gesture", "optical", "color-field", "serial"})
REVIEW = frozenset({"optical", "kinetic", "score", "camera", "trail"})


@dataclass(frozen=True)
class Score:
    density: int = 6
    frame_count: int = 24
    ticks_per_frame: int = 4
    playhead_hz: int = 120
    amplitude: float = 12
    trail_length: int = 3
    viewport: int = 460
    instruction: str = "sweep"


def parse_score(raw):
    keys = {
        "density",
        "frameCount",
        "ticksPerFrame",
        "playheadHz",
        "amplitude",
        "trailLength",
        "viewport",
        "instruction",
    }
    if type(raw) is not dict or set(raw) != keys:
        raise Refusal("score_fields")
    for key, lo, hi in (
        ("density", 2, 14),
        ("frameCount", 4, 80),
        ("ticksPerFrame", 2, 16),
        ("trailLength", 1, 6),
        ("viewport", 160, 1920),
    ):
        if type(raw[key]) is not int:
            raise Refusal("score_budget")
        bounded(raw[key], lo, hi, "score_budget")
    if type(raw["playheadHz"]) is not int or raw["playheadHz"] not in (60, 120, 240):
        raise Refusal("score_clock")
    if raw["instruction"] not in ("hold", "sweep", "orbit"):
        raise Refusal("unknown_instruction")
    amplitude = bounded(raw["amplitude"], 0, 28, "score_amplitude")
    return Score(
        raw["density"],
        raw["frameCount"],
        raw["ticksPerFrame"],
        raw["playheadHz"],
        amplitude,
        raw["trailLength"],
        raw["viewport"],
        raw["instruction"],
    )


def score_record(score):
    return {
        "density": score.density,
        "frameCount": score.frame_count,
        "ticksPerFrame": score.ticks_per_frame,
        "playheadHz": score.playhead_hz,
        "amplitude": score.amplitude,
        "trailLength": score.trail_length,
        "viewport": score.viewport,
        "instruction": score.instruction,
    }


def _gesture(x, y, radius):
    return tuple(
        value
        for u, v in TRACE
        for value in (x + (u * 2 - 1) * radius, y + v * radius * 0.8)
    )


def _position(index, x, y, score, frame):
    phase = tau * frame / (score.frame_count - 1)
    return x, y + score.amplitude * sin(phase + tau * index / len(OBJECTS))


def _world(mode, score, frame):
    if mode in {"contour", "facets", "optical"}:
        return plan(mode, score.density)
    parts = [Primitive("ground", "line", (38, 230, 426, 230), 1, "ground", 1)]
    for i, (identity, x, y, radius) in enumerate(OBJECTS):
        tint = (2, 3, 4)[i]
        if mode == "gesture":
            parts.append(
                Primitive(identity, "line", _gesture(x, y, radius), tint, identity, 4)
            )
        elif mode == "color-field":
            parts.append(
                Primitive(
                    identity,
                    "rect",
                    (x - radius, y - radius, radius * 2, radius * 2),
                    tint,
                    identity,
                )
            )
        elif mode == "serial":
            for j in range(score.density):
                parts.append(
                    Primitive(
                        f"{identity}-{j}",
                        "rect",
                        (
                            x - radius + 2 * radius * j / score.density,
                            y - radius + 4 * (j % 2),
                            radius / score.density,
                            radius * 2 - 8 * (j % 2),
                        ),
                        tint,
                        identity,
                    )
                )
        elif mode == "score":
            phase = tau * frame / (score.frame_count - 1)
            for j in range(score.density):
                angle = tau * j / score.density
                if score.instruction == "orbit":
                    angle += phase
                reach = radius
                if score.instruction == "sweep":
                    reach += 0.5 * score.amplitude * sin(phase + angle)
                dx, dy = reach * sin(angle + tau / 4), reach * sin(angle)
                parts.append(
                    Primitive(
                        f"{identity}-{j}",
                        "line",
                        (x + 0.4 * dx, y + 0.4 * dy, x + dx, y + dy),
                        tint,
                        identity,
                        2,
                    )
                )
        else:
            if mode == "trail":
                for lag in range(min(frame, score.trail_length), 0, -1):
                    a, b = _position(i, x, y, score, frame - lag)
                    parts.append(
                        Primitive(
                            f"{identity}-trail-{lag}",
                            "circle",
                            (a, b, max(2, radius * 0.7 - 2 * lag)),
                            5,
                            "trail",
                        )
                    )
            if mode in {"kinetic", "trail"}:
                x, y = _position(i, x, y, score, frame)
            parts.append(
                Primitive(identity, "circle", (x, y, radius * 0.83), tint, identity)
            )
    return tuple(parts)


def _translated(part, dx):
    coords = part.coordinates
    if part.shape in ("rect", "circle", "label"):
        coords = (coords[0] + dx, *coords[1:])
    else:
        coords = tuple(v + dx if i % 2 == 0 else v for i, v in enumerate(coords))
    return replace(part, coordinates=coords)


def _stroke_energy(part):
    if part.shape != "line":
        return 0
    points = tuple(zip(part.coordinates[::2], part.coordinates[1::2]))
    return part.stroke * sum(
        hypot(a - c, b - d) for (a, b), (c, d) in zip(points, points[1:])
    )


@dataclass(frozen=True)
class Replay:
    mode: str
    score: Score = Score()
    reduced: bool = True
    frame: int = 0
    playing: bool = False

    def __post_init__(self):
        parse_score(score_record(self.score))
        if (
            self.mode not in STUDIES
            or type(self.reduced) is not bool
            or type(self.playing) is not bool
        ):
            raise Refusal("motion_presentation")
        if type(self.frame) is not int or not 0 <= self.frame < self.score.frame_count:
            raise Refusal("motion_frame")
        if self.playing and self.reduced:
            raise Refusal("reduced_motion")
        if self.mode == "optical" and not self.reduced:
            # Account for the maximum slant of neighboring lines as well as their width.
            minimum_gap = (
                min(2 * r for _, _, _, r in OBJECTS) / self.score.density - 3 - 1.7
            )
            if minimum_gap * self.score.viewport / 460 < 2:
                raise Refusal("optical_aliasing")

    def seek(self, frame):
        return replace(self, frame=frame)

    def play(self):
        return replace(self, playing=not self.reduced)

    def pause(self):
        return replace(self, playing=False)

    def step(self):
        return self.seek(min(self.frame + 1, self.score.frame_count - 1))

    def advance(self):
        if not self.playing:
            return self
        next_frame = self.step()
        return (
            next_frame.pause()
            if next_frame.frame == self.score.frame_count - 1
            else next_frame
        )

    def world(self):
        if self.reduced and self.mode == "optical":
            return _world("contour", self.score, 0)
        return _world(self.mode, self.score, 0 if self.reduced else self.frame)

    def screen(self):
        if self.mode != "camera" or self.reduced:
            return self.world()
        phase = tau * self.frame / (self.score.frame_count - 1)
        return tuple(
            _translated(part, self.score.amplitude * sin(phase))
            for part in self.world()
        )

    def receipt(self):
        parts = self.world()
        return {
            "frame": self.frame,
            "ticks": [self.frame * self.score.ticks_per_frame, self.score.playhead_hz],
            "landmarkIds": [
                identity
                for identity, *_ in OBJECTS
                if any(p.layer == identity for p in parts)
            ],
            "landmarkReference": {identity: [x, y] for identity, x, y, _ in OBJECTS},
            "sceneLandmarks": {
                p.id: p.coordinates[:2]
                for p in parts
                if p.shape == "circle" and p.layer != "trail"
            },
            "primitiveCount": len(parts),
            "strokeEnergy": round(sum(_stroke_energy(p) for p in parts), 4),
            "cadenceTicks": self.score.ticks_per_frame,
            "negativeSpaceRatio": round(
                1 - sum((2 * r) ** 2 for _, _, _, r in OBJECTS) / (460 * 270), 4
            ),
            "negativeSpaceMethod": "fixed subject envelope reference",
            "presentation": (
                "optical-static"
                if self.mode == "optical" and not self.reduced
                else (
                    "static-alternative"
                    if self.reduced
                    else (
                        "static"
                        if self.mode in STATIC
                        or (self.mode == "score" and self.score.instruction == "hold")
                        else (
                            "camera-transform"
                            if self.mode == "camera"
                            else "actual-motion"
                        )
                    )
                )
            ),
            "accessibilityReview": (
                "required" if self.mode in REVIEW else "static-reference"
            ),
            "flashCertification": False,
        }

    def artwork(self):
        return svg(
            self.screen(),
            f"Original still life study — {self.mode}",
            width=460,
            height=270,
        )
