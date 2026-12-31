"""Fixed authored retrieval cohort with an independent SQLite FTS5 baseline."""

import json
import math
import resource
import sqlite3
import time

from retrieval import (
    Candidate,
    Scope,
    Source,
    View,
    digest,
    search,
    seal,
    tokenize,
)

AT = "2026-03-01T00:00:00.000Z"
SCOPE = Scope(31, "synthetic-art", "a" * 40, "engineering", AT)
CONCEPTS = [
    ("axis", "lattice", "recursion"),
    ("velocity", "flow", "advection"),
    ("density", "sampling", "pointcloud"),
    ("camera", "projection", "viewport"),
    ("uniform", "binding", "shader"),
    ("palette", "colour", "interpolation"),
]
CASES = (
    ("axis lattice", 0),
    ("recursive grid", 0),
    ("velocity flow", 1),
    ("moving field", 1),
    ("density pointcloud", 2),
    ("spread particles", 2),
    ("camera projection", 3),
    ("view transform", 3),
    ("uniform binding", 4),
    ("GPU parameter group", 4),
    ("palette interpolation", 5),
    ("blend hues", 5),
)
ALIASES = [
    {"recursive", "grid"},
    {"moving", "field"},
    {"spread", "particles"},
    {"view", "transform"},
    {"gpu", "parameter", "group"},
    {"blend", "hues"},
]


def corpus(count):
    output = []
    for i, words in enumerate(CONCEPTS):
        source_text = f"Declare stable parameters for {' '.join(words)}.\n"
        src = Source(
            f"truth-{i}",
            31,
            "synthetic-art",
            "a" * 40,
            f"examples/sample-{i}.wgsl",
            "d" * 40,
            1,
            1,
            words[0],
            digest(source_text.encode()),
            ("engineering",),
            None,
        )
        output.append(Candidate(src, lambda value=source_text: value))
    for i in range(count - len(output)):
        value = f"synthetic component number {i} deterministic fixture data"
        ref = Source(
            f"noise-{i}",
            31,
            "synthetic-art",
            "a" * 40,
            f"tools/{i}.rs",
            "b" * 40,
            1,
            1,
            f"component{i}",
            digest(value.encode()),
            ("engineering",),
            None,
        )
        output.append(Candidate(ref, lambda value=value: value))
    return output


def fixture_vector(text):
    set_ = set(tokenize(text))
    return [
        int(bool(set_ & (set(group) | alias)))
        for group, alias in zip(CONCEPTS, ALIASES)
    ]


def fixture_score(query, text):
    return sum(a * b for a, b in zip(fixture_vector(query), fixture_vector(text)))


def independent_baseline(candidates):
    db = sqlite3.connect(":memory:")
    db.execute("create virtual table passages using fts5(id UNINDEXED, symbol, body)")
    db.executemany(
        "insert into passages values (?,?,?)",
        ((row.source.id, row.source.symbol, row.load()) for row in candidates),
    )

    def run(query):
        tokens = tokenize(query)
        expression = " OR ".join(f'"{token}"' for token in tokens)
        return [
            r[0]
            for r in db.execute(
                "select id from passages where passages match ? order by bm25(passages), id limit 5",
                (expression,),
            )
        ]

    return db, run


def evaluate(count):
    candidates = corpus(count)
    authority = lambda: View("fixture-epoch", lambda _: True)
    modes = [
        "sqlite-fts5",
        "lexical",
        "symbol",
        "dense",
        "fusion",
        "rerank-10",
        "rerank-25",
    ]
    db, baseline = independent_baseline(candidates)
    results = {}
    try:
        for mode in modes:
            ranks, times = [], []
            for query, answer in CASES:
                started = time.perf_counter()
                if mode == "sqlite-fts5":
                    got = baseline(query)
                else:
                    response = search(
                        query,
                        candidates,
                        SCOPE,
                        authority,
                        mode,
                        fixture_vector,
                        fixture_score,
                    )
                    got = [row["id"] for row in response["hits"]]
                times.append((time.perf_counter() - started) * 1000)
                ranks.append(
                    got.index(f"truth-{answer}") + 1 if f"truth-{answer}" in got else 0
                )
            results[mode] = {
                "recallAt5": sum(bool(rank) for rank in ranks) / len(ranks),
                "mrrAt5": sum(1 / rank for rank in ranks if rank) / len(ranks),
                "p95Ms": sorted(times)[math.ceil(len(times) * 0.95) - 1],
            }
    finally:
        db.close()
    return {
        "size": count,
        "cohortDigest": seal(CASES),
        "fixtureDigest": seal([r.source.digest for r in candidates]),
        "evidenceClass": "synthetic",
        "learnedRuntime": "unavailable",
        "queries": len(CASES),
        "peakProcessRssKiB": resource.getrusage(resource.RUSAGE_SELF).ru_maxrss,
        "variants": results,
    }


if __name__ == "__main__":
    print(json.dumps([evaluate(n) for n in (100, 1000, 10000)], indent=2))
