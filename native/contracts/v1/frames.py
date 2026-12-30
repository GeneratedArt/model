"""Fixture reader for the proposed v1 native wire contract."""

import json
from pathlib import Path
import re
from typing import Any

MAX_FRAME_BYTES = 65_536
SCHEMA = json.loads(Path(__file__).with_name("frame.schema.json").read_text(encoding="utf-8"))


class FrameError(ValueError):
    """The input is outside the v1 envelope."""


def matches(rule: dict[str, Any], value: Any) -> bool:
    if "oneOf" in rule:
        return sum(matches(choice, value) for choice in rule["oneOf"]) == 1
    if "anyOf" in rule:
        return any(matches(choice, value) for choice in rule["anyOf"])
    if "const" in rule:
        constant = rule["const"]
        return type(value) is type(constant) and value == constant
    if "enum" in rule:
        return type(value) is str and value in rule["enum"]
    match rule["type"]:
        case "string":
            if type(value) is not str:
                return False
            if "pattern" in rule:
                return re.fullmatch(rule["pattern"], value) is not None
            return rule["minLength"] <= len(value) <= rule["maxLength"]
        case "integer":
            return type(value) is int and rule["minimum"] <= value <= rule["maximum"]
        case "null":
            return value is None
        case "array":
            return (
                type(value) is list
                and rule["minItems"] <= len(value) <= rule["maxItems"]
                and all(matches(rule["items"], item) for item in value)
            )
        case "object":
            return (
                type(value) is dict
                and value.keys() == rule["properties"].keys()
                and all(matches(child, value[key]) for key, child in rule["properties"].items())
            )
        case _:
            raise RuntimeError("unsupported schema rule")


def encode(value: dict[str, Any]) -> bytes:
    if not matches(SCHEMA, value):
        raise FrameError("invalid_frame")
    try:
        wire = (json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n").encode()
    except UnicodeError:
        raise FrameError("invalid_frame") from None
    if len(wire) > MAX_FRAME_BYTES:
        raise FrameError("invalid_frame")
    return wire


def decode(wire: bytes) -> dict[str, Any]:
    if len(wire) > MAX_FRAME_BYTES:
        raise FrameError("invalid_frame")
    try:
        value = json.loads(wire.decode("utf-8"))
    except (ValueError, RecursionError):
        raise FrameError("invalid_frame") from None
    if encode(value) != wire:
        raise FrameError("invalid_frame")
    return value
