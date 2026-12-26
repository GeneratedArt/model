#!/usr/bin/env python3
"""Second implementation of the README decision rules, used only for comparison.

Reads {"graph": ..., "requests": [...]} lines on stdin and writes the outcome of
each request. It works per rule over sets rather than sharing any structure with
src/evaluate.ts. Input graphs must already be valid.
"""
import json
import sys

WEAK = {"platform-default", "public-url", "unknown"}


def closure(graph, start, stop=frozenset()):
    found, frontier = {start}, {start}
    while frontier:
        frontier = {e["to"] for e in graph["edges"] if e["from"] in frontier - stop} - found
        found |= frontier
    return found


def active(graph, kind, ident, at):
    live = {}
    for e in graph["events"]:
        if e["at"] <= at and e["kind"] != "resolve" and e["target"] == {"type": kind, "id": ident}:
            live[e["id"]] = e["kind"]
    recorders = {x["recordedBy"] for x in graph["grants"] if ident == x["id" if kind == "grant" else "subject"]}
    settlements = [e for e in graph["events"] if e["at"] <= at and e["kind"] == "resolve" and e["target"]["id"] in live]
    for e in settlements:
        if e["actor"] in recorders:
            live[e["target"]["id"]] = "dispute"
    for e in settlements:
        if e["actor"] not in recorders:
            live.pop(e["target"]["id"], None)
    return set(live.values())


def node_outcome(graph, node, purpose, at, ctx):
    flags = active(graph, "node", node, at)
    if flags & {"withdraw", "takedown", "quarantine"}:
        return "denied"
    if flags:
        return "pending_review"
    live, proven, permitted = set(), set(), {}
    mine = {x["id"]: x for x in graph["grants"] if x["subject"] == node}
    for i, x in mine.items():
        state = active(graph, "grant", i, at)
        if not state & {"withdraw", "takedown"} and x["validFrom"] <= at and (x["expiresAt"] is None or at < x["expiresAt"]):
            live.add(i)
            checked = any(e["verification"] == "verified" and e["verifiedAt"] <= at and e["verifiedBy"] != x["recordedBy"] for e in x["evidence"])
            contested = bool(state) or any(e["verification"] == "disputed" for e in x["evidence"])
            if checked and not contested and x["basis"]["type"] not in WEAK:
                proven.add(i)
    for i, x in mine.items():
        if purpose not in x["permits"]:
            continue
        lim = x.get("limits", {})
        outside = ("territories" in lim and "territory" in ctx and ctx["territory"] not in lim["territories"]) or \
                  ("venues" in lim and "venue" in ctx and ctx["venue"] not in lim["venues"]) or \
                  ("maxCopies" in lim and "copies" in ctx and not 1 <= ctx["copies"] <= lim["maxCopies"])
        missing = any(a in lim and b not in ctx for a, b in (("territories", "territory"), ("venues", "venue"), ("maxCopies", "copies")))
        if i not in live:
            permitted[i] = "denied"
        elif i not in proven or (purpose == "training" and x["basis"]["type"] in {"license", "public-domain"}):
            permitted[i] = "pending_review"
        else:
            permitted[i] = "denied" if outside else "pending_review" if missing else "eligible"
    banned = {i for i in live if purpose in mine[i]["prohibits"]}
    results = set(permitted.values())
    if "eligible" in results:
        return "pending_review" if banned else "eligible"
    if banned & proven:
        return "denied"
    if banned or "pending_review" in results:
        return "pending_review"
    if results or proven:
        return "denied"
    return "pending_review"


def decide(graph, r):
    if r["subject"] not in {n["id"] for n in graph["nodes"]}:
        return "pending_review"
    at, ctx = r["at"], r.get("context", {})
    needed = closure(graph, r["subject"])
    seen = {node_outcome(graph, n, r["purpose"], at, ctx) for n in needed}
    # Consent to train travels with the model, whatever the model's output is used for.
    kind = {n["id"]: n["kind"] for n in graph["nodes"]}
    tools, made = {"platform-software", "dependency"}, {"output", "derivative", "model-weights"}
    for edge in graph["edges"]:
        source, target = edge["from"], edge["to"]
        if source in needed and edge["relation"] == "trained-on":
            seen |= {node_outcome(graph, n, "training", at, ctx) for n in closure(graph, target)}
    for n in needed:
        if kind[n] == "model-weights":
            seen |= {node_outcome(graph, x, "training", at, ctx) for e in graph["edges"] if e["from"] == n for x in closure(graph, e["to"]) if kind[x] not in tools}
        if kind[n] in made and {kind[x] for x in closure(graph, n, {t for t in kind if kind[t] in tools})} <= tools | made | {"font"}:
            seen.add("pending_review")
    return "denied" if "denied" in seen else "pending_review" if "pending_review" in seen else "eligible"


for line in sys.stdin:
    job = json.loads(line)
    print(json.dumps([decide(job["graph"], r) for r in job["requests"]]))
