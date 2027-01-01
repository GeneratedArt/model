"""Typed, offline fact query entry point for the technique planner."""

import json
import sys
from art_history import Graph, Refusal, _pairs, array, closed


def dispatch(raw):
    q = closed(raw, "text locale place medium date relation withdrawnSources")
    if type(q["text"]) is not str:
        raise Refusal("record_text")
    start = end = None
    if q["date"] is not None:
        span = array(q["date"], 2, 2)
        start, end = span
    graph = Graph.load(withdrawals=array(q["withdrawnSources"], 0, 256))
    return graph.query(
        q["text"], language=q["locale"], place=q["place"], medium=q["medium"],
        date=start, date_end=end, relation=q["relation"], mode="facts", limit=8,
    )


if __name__ == "__main__":
    try:
        payload = sys.stdin.buffer.read(12_001)
        if not 1 <= len(payload) <= 12_000:
            raise Refusal("query_bounds")
        print(json.dumps(dispatch(json.loads(payload, object_pairs_hook=_pairs)), ensure_ascii=True))
    except (OSError, ValueError, TypeError, RecursionError):
        sys.exit("history_query_refused")
