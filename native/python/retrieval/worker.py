"""Bounded offline ranking transport for the authoritative repository index."""

import json
import os
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from retrieval import Candidate, Refusal, Scope, Source, View, search


def handle(data, *, embed=None, rerank=None, strict=False):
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
        local=embed,
        rerank=rerank,
        require_local=strict,
    )


def backend_spec(value, embedding):
    fields = {"graphDigest", "tokenizerDigest", "maxTokens", "output"}
    if embedding:
        fields |= {"pooling", "dimensions"}
    if (
        type(value) is not dict or set(value) != fields
        or not all(type(value[k]) is str and re.fullmatch(r"[a-f0-9]{64}", value[k])
                   for k in ("graphDigest", "tokenizerDigest"))
        or type(value["output"]) is not str
        or not re.fullmatch(r"[a-zA-Z0-9_.:-]{1,128}", value["output"])
        or type(value["maxTokens"]) is not int or not 8 <= value["maxTokens"] <= 1024
        or (embedding and (value["pooling"] not in ("mean", "sentence")
                           or type(value["dimensions"]) is not int
                           or not 1 <= value["dimensions"] <= 512))
    ):
        raise Refusal("invalid_local_profile")
    return value


def local_request(data):
    from local_models import OnnxTask, runtime_fingerprint

    for kind in ("net", "mnt", "user"):
        host = os.environ.get("GENERATEDART_HOST_" + kind.upper(), "")
        if not re.fullmatch(rf"{kind}:\[[0-9]+\]", host) or os.readlink("/proc/self/ns/" + kind) == host:
            raise Refusal("isolation_unavailable")
    if type(data) is not dict or set(data) != {"request", "models"}:
        raise Refusal("invalid_local_request")
    models, request = data["models"], data["request"]
    if (
        type(models) is not dict or set(models) != {"runtimeDigest", "embedding", "reranker"}
        or type(request) is not dict
        or request.get("mode") not in {"dense", "fusion", "rerank-10", "rerank-25"}
        or request["mode"].startswith("rerank-") != (models["reranker"] is not None)
    ):
        raise Refusal("invalid_local_profile")
    root = Path("/approved-packages")
    if runtime_fingerprint(root) != models["runtimeDigest"]:
        raise Refusal("runtime_identity_mismatch")
    sys.path.append(str(root))
    embedding = OnnxTask(Path("/approved-assets/embed"), backend_spec(models["embedding"], True), "embed")
    reranker = (
        OnnxTask(Path("/approved-assets/rank"), backend_spec(models["reranker"], False), "rank")
        if models["reranker"] is not None else None
    )
    result = handle(request, embed=embedding, rerank=reranker, strict=True)
    return {
        **result,
        "execution": {
            "runtime": "onnxruntime-cpu",
            "runtimeDigest": models["runtimeDigest"],
            "embeddingDigest": models["embedding"]["graphDigest"],
            "embeddingTokenizerDigest": models["embedding"]["tokenizerDigest"],
            "rerankerDigest": models["reranker"]["graphDigest"] if reranker else None,
            "rerankerTokenizerDigest": models["reranker"]["tokenizerDigest"] if reranker else None,
            "vectors": embedding.calls,
            "pairs": reranker.calls if reranker else 0,
        },
    }


if __name__ == "__main__":
    try:
        body = sys.stdin.buffer.read(4_000_001)
        if len(body) > 4_000_000:
            raise Refusal("transport_budget")
        data = json.loads(body)
        if sys.argv[1:] == ["--local-onnx"]:
            result = local_request(data)
        elif not sys.argv[1:]:
            result = handle(data)
        else:
            raise Refusal("invalid_transport")
        print(json.dumps(result, separators=(",", ":"), allow_nan=False))
    except (ValueError, TypeError, AttributeError, KeyError, RecursionError, OSError, RuntimeError, ImportError):
        print('{"error":"retrieval_request_refused"}')
        sys.exit(2)
