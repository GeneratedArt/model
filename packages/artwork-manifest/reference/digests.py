#!/usr/bin/env python3
"""Recomputes fixture digests from the README definition, without the TypeScript code.

usage: digests.py <fixture-dir>    prints {"name": {"recipe", "intent", "token", "manifest"}}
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
    recipe = digest("artwork-recipe/v1", {
        "bundle": digest("artwork-bundle/v1", tree),
        "entrypoint": m["bundle"]["entrypoint"],
        "dependencies": by_name(m["dependencies"]),
        "externalInputs": by_name(m["externalInputs"]),
        "seed": {**m["seed"], "streams": by_name(m["seed"]["streams"])},
        "parameters": by_name(m["parameters"]),
        "runtime": m["runtime"],
        "frame": m["frame"],
    })
    token = None
    if m["mint"] and m["token"]:
        token = digest("artwork-token/v1", {
            "chainId": m["mint"]["chainId"], "contract": m["mint"]["contract"], **m["token"]})
    out[path.stem] = {
        "recipe": recipe,
        "intent": digest("artwork-intent/v1", {"recipe": recipe, "reproducibility": m["reproducibility"]}),
        "token": token,
        "manifest": digest("artwork-manifest/v1", m),
    }
print(json.dumps(out))
