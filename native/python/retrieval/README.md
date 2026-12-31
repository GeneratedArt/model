# Permission-scoped native retrieval

Issue [#176](https://github.com/GeneratedArt/model/issues/176). The Python lane ranks
normalized chunks from the existing repository graph. Locate each chunk with repository,
namespace, commit, file, blob, source range, symbol and content digest. Validate purpose,
classification, expiry and the active authorization view before loading text. Recheck
the epoch after ranking. The optional vector overlay stores no source text and is discarded
on an authority or version mismatch.

The benchmark compares an independent SQLite FTS5 baseline, Python BM25, symbol ranking,
fixture dense signals, reciprocal rank fusion and top-10/top-25 fixture reranking.
The same 12 authored synthetic questions are used at 100, 1,000 and 10,000 candidates.
The synthetic semantic signal is a small rule fixture. It carries no learned qualification.
Local embedding and reranking implementations can be supplied by an authorized host.
Their runtime and model approval remains separate. The existing Ask integration
uses a bounded offline transport over already permitted chunks; production integration
with the proposed native protocol is pending its wider review.

```sh
pnpm test apps/ask
python3 -B native/python/retrieval/benchmark.py
```

If retrieval scope changes during ranking, discard the result. Use the existing lexical
path when the native worker or approved model is unavailable. Rebuild derived vectors
from the current graph and authority when rolling back.
