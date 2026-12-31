"""Select bounded deterministic repository facts, never execute indexed code."""

import json
import re
import sys

VERSION = "repository-facts/1"
KINDS = {"symbol", "binding", "route", "column", "workflow", "constant", "arithmetic"}
ARITHMETIC = {"add", "subtract", "multiply", "divide-exact"}


def select(request, candidates):
    if request["kind"] not in KINDS or len(candidates) > 1024:
        raise ValueError("fact_bounds")

    def hits(name):
        return [
            row
            for row in candidates
            if row["name"] == name
            and (request["path"] is None or row["path"] == request["path"])
            and (request["language"] is None or row["language"] == request["language"])
            and (request["method"] is None or row["method"] == request["method"])
        ]

    def abstain(reason):
        return {
            "version": VERSION,
            "outcome": "abstain",
            "reason": reason,
            "picks": [],
            "value": None,
        }

    def answer(rows, value):
        return {
            "version": VERSION,
            "outcome": "answer",
            "reason": None,
            "picks": [row["id"] for row in rows],
            "value": value,
        }

    if request["kind"] == "arithmetic":
        if request["operator"] not in ARITHMETIC or len(request["operands"]) != 2:
            raise ValueError("invalid_operator")
        chosen = []
        for name in request["operands"]:
            options = hits(name)
            if len(options) != 1 or type(options[0]["value"]) is not int:
                return abstain(
                    "conflict" if len(options) > 1 else "unsupported_operand"
                )
            chosen.append(options[0])
        x, y = [row["value"] for row in chosen]
        cap = (1 << 53) - 1
        if not -cap <= x <= cap or not -cap <= y <= cap:
            return abstain("out_of_bounds")
        match request["operator"]:
            case "add":
                value = x + y
            case "subtract":
                value = x - y
            case "multiply":
                value = x * y
            case "divide-exact":
                if y == 0 or x % y != 0:
                    return abstain("unsupported_operand")
                value = x // y
        return (
            answer(chosen, value) if -cap <= value <= cap else abstain("out_of_bounds")
        )
    options = hits(request["name"])
    if len(options) != 1:
        return abstain("conflict" if options else "no_evidence")
    if options[0]["value"] is None:
        return abstain("unsupported")
    return answer(options, options[0]["value"])


def handle(data):
    if type(data) is not dict or set(data) != {"request", "candidates"}:
        raise ValueError("invalid_fact_envelope")
    request, rows = data["request"], data["candidates"]
    if set(request) != {
        "kind",
        "name",
        "path",
        "language",
        "method",
        "operator",
        "operands",
    }:
        raise ValueError("invalid_fact_request")
    seen = set()
    for row in rows:
        if (
            set(row) != {"id", "name", "path", "language", "method", "value"}
            or not re.fullmatch(r"[a-f0-9]{64}", row["id"])
            or row["id"] in seen
        ):
            raise ValueError("invalid_fact_candidates")
        seen.add(row["id"])
    return select(request, rows)


if __name__ == "__main__":
    try:
        body = sys.stdin.buffer.read(1_000_001)
        if len(body) > 1_000_000:
            raise ValueError("transport_budget")
        print(
            json.dumps(handle(json.loads(body)), separators=(",", ":"), allow_nan=False)
        )
    except (ValueError, KeyError, TypeError, RecursionError):
        print('{"error":"fact_request_refused"}')
        sys.exit(2)
