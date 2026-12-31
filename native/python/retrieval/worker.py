"""Offline lexical/symbol transport. Local model installation is outside this worker."""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from retrieval import Candidate, Refusal, Scope, Source, View, search


def handle(data):
    if type(data) is not dict or data.keys() != {
        "query",
        "scope",
        "chunks",
        "mode",
        "limit",
        "epoch",
    }:
        raise Refusal("invalid_transport")
    scope = Scope(**data["scope"])
    entries = []
    for chunk in data["chunks"]:
        if chunk.keys() != {"source", "text"}:
            raise Refusal("invalid_chunk")
        source = Source(**chunk["source"])
        entries.append(Candidate(source, lambda chunk=chunk: chunk["text"]))
    return search(
        data["query"],
        entries,
        scope,
        lambda: View(data["epoch"], lambda _source: True),
        mode=data["mode"],
        limit=data["limit"],
    )


if __name__ == "__main__":
    try:
        body = sys.stdin.buffer.read(4_000_001)
        if len(body) > 4_000_000:
            raise Refusal("transport_budget")
        print(json.dumps(handle(json.loads(body)), separators=(",", ":")))
    except (Refusal, ValueError, TypeError, AttributeError, KeyError, RecursionError):
        print('{"error":"retrieval_request_refused"}')
        sys.exit(2)
