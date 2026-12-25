#!/usr/bin/env python3
"""Recomputes fixture digests from the README definition, without the TypeScript code.

usage: digests.py <fixture-dir>    prints {"name": {"recipe", "intent", "sample", "token", "manifest"}}
The fixtures only use numbers whose Python and ECMAScript spellings agree.
"""
import hashlib
import json
import pathlib
import sys


def canon(value):
    # Fixture keys are ASCII, where code point and UTF-16 order agree.
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def digest(domain, value):
    return "sha256:" + hashlib.sha256(f"generatedart:{domain}\n{canon(value)}".encode()).hexdigest()


def by_name(items):
    return sorted(items, key=lambda x: x["name"])


out = {}
for path in sorted(pathlib.Path(sys.argv[1]).glob("*.json")):
    m = json.loads(path.read_text("utf-8"))
    tree = sorted([f["path"], f["digest"], f["byteLength"]] for f in m["bundle"]["files"])
    def recipe_with(seed):
        return digest("artwork-recipe/v1", {
            "bundle": digest("artwork-bundle/v1", tree),
            "entrypoint": m["bundle"]["entrypoint"],
            "dependencies": by_name(m["dependencies"]),
            "externalInputs": by_name(m["externalInputs"]),
            "seed": {**seed, "streams": by_name(seed["streams"])},
            "parameters": by_name(m["parameters"]),
            "runtime": m["runtime"],
            "frame": m["frame"],
        })

    recipe = recipe_with(m["seed"])
    approved, promise = recipe, m["reproducibility"]
    if m["seed"]["source"] in ("sample", "token-hash"):
        # One approval covers every token, so nothing that depends on a single hash is in it.
        approved = recipe_with({**m["seed"], "source": "token-hash", "input": None, "seed32": None})
        if "checkpoints" in promise:
            at = [{k: v for k, v in c.items() if k in ("frame", "event")} for c in promise["checkpoints"]]
            promise = {**promise, "checkpoints": at}
    token = None
    if m["mint"] and m["token"]:
        token = digest("artwork-token/v1", {
            "chainId": m["mint"]["chainId"], "contract": m["mint"]["contract"], **m["token"]})
    out[path.stem] = {
        "recipe": recipe,
        "intent": digest("artwork-intent/v3", {"artist": m["artwork"]["artistId"], "project": m["artwork"]["projectId"], "recipe": approved, "reproducibility": promise}),
        "sample": digest("artwork-sample/v1", {"recipe": recipe, "reproducibility": m["reproducibility"]}),
        "token": token,
        "manifest": digest("artwork-manifest/v1", m),
    }
print(json.dumps(out))
