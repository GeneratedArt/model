# Permission-scoped native retrieval

Issue [#176](https://github.com/GeneratedArt/model/issues/176). The Python lane ranks
normalized chunks from the existing repository graph. Locate each chunk with repository,
namespace, commit, file, blob, source range, symbol and content digest. Validate purpose,
classification, expiry and the active authorization view before loading text. Recheck
the epoch after ranking. The optional vector overlay stores no source text and is discarded
on an authority or version mismatch. Cached vectors carry no standalone authority.
The worker bounds aggregate candidate text to 24 MiB. Ask applies a tighter 3 MB limit
and protects model requests with the current source selection.

The synthetic benchmark compares independent SQLite FTS5, Python BM25, symbol ranking,
fixture dense signals, reciprocal rank fusion and top-10/top-25 fixture reranking on 12
authored questions at 100, 1,000 and 10,000 candidates. Run it independently:

```sh
pnpm test apps/ask
python3 -B native/python/retrieval/test_retrieval.py
python3 -B native/python/retrieval/benchmark.py
```

Rebuild derived vectors from the current revision and authority when rolling back.
The workspace inference protocol currently serves generation. The optional retrieval
transport below uses its own bounded workers behind Ask pending shared-protocol review.

## Approved local ONNX retrieval

This worker provides optional sentence embeddings and cross-encoder ranking for the existing
repository graph. It uses ONNX Runtime's CPU provider with one inference thread and no
provider fallback. The supported inputs are rank-two int64 `input_ids`, `attention_mask`
and optional `token_type_ids`. An embedding output is float32 with shape
`[1, dimensions]` or `[1, tokens, dimensions]` for attention-mask mean pooling. A reranker
returns one float32 relevance score for each query-passage pair. The approved tokenizer JSON
defines tokenization and special tokens. The profile supplies bounded token truncation and
the named model output. Use a self-contained export compatible with this preprocessing.
External ONNX tensor files, custom ops and provider-specific runtimes are outside this adapter.

### Host commissioning

Use a trusted Linux host with `/usr/bin/python3`, Bubblewrap supporting
`--disable-userns`, and `/usr/bin/prlimit`. Stage a reviewed, ABI-compatible bundle
containing NumPy, ONNX Runtime CPU and tokenizers, and the separately approved model and
tokenizer files. Keep the bundle, models and approval in canonical owner-only locations
outside Git. Keep these files stable during runs. The approval is an operator-issued local
artifact, so issue it through the same trusted host account that runs the CLI.

Check namespace availability and fingerprint the installed interpreter and staged packages:

```sh
/usr/bin/bwrap --unshare-all --unshare-user --disable-userns --assert-userns-disabled \
  --die-with-parent --new-session --cap-drop ALL \
  --ro-bind /usr /usr --ro-bind-try /lib /lib --ro-bind-try /lib64 /lib64 -- /usr/bin/true
sha256sum /usr/bin/python3
/usr/bin/python3 -I -S -B native/python/retrieval/local_models.py --fingerprint-runtime /private/site-packages
```

Create owner-only JSON with these fields. Replace placeholders with preapproved values and
the canonical paths. Hex digests are 64 lowercase digits without a prefix.

```json
{
  "version": 1,
  "repositoryId": 1510083655,
  "namespace": "model",
  "classification": "private",
  "revision": "<full-commit>",
  "purpose": "engineering",
  "validUntil": "<UTC timestamp with milliseconds>",
  "paths": ["packages/repo-graph/src/github.ts"],
  "pythonDigest": "<hex>",
  "runtimeDigest": "<hex>",
  "sitePackages": "/private/site-packages",
  "embedding": {
    "graph": "/private/embedding.onnx",
    "graphDigest": "<hex>",
    "tokenizer": "/private/embedding-tokenizer.json",
    "tokenizerDigest": "<hex>",
    "maxTokens": 256,
    "output": "<model output name>",
    "dimensions": 384,
    "pooling": "mean"
  }
}
```

To commission a reranker, add a `reranker` object with its own `graph`, `graphDigest`,
`tokenizer`, `tokenizerDigest`, `maxTokens` and `output`. Use the reviewed ONNX scalar
output with the same pair encoding as the approved model. Each artifact's `sha256sum`
must agree with its approved identity. The runtime verifies both artifact files before use.

```sh
node apps/ask/src/cli.ts --repo . --repository GeneratedArt/model --repository-id 1510083655 \
  --ref <full-commit> --native-retrieve dense --retrieval-approval /private/retrieval.json \
  "readGitHubArchive"
```

Check the output for the expected `onnxruntime-cpu` receipt, runtime, graph and tokenizer
digests, vector count and exact revision-bound citations. Repeat with `rerank-10` and check
the pair count. Include the same approved corpus in the [matched evaluation](../../../apps/ask/README.md#local-learned-retrieval).

The worker runs in distinct user, mount and network namespaces. The launcher mounts the
host system runtime and approved assets read-only, passes no caller environment, bounds
address space to 4 GiB, CPU time to 45 seconds, wall time to 50 seconds, and terminates
the Bubblewrap process on timeout. A run uses a single-use 16 MiB scratch filesystem. Unavailable
namespaces, changed approvals, expired grants, unsupported model shapes and artifact
mismatches refuse the learned request. Delete or expire the approval to revoke future
requests. The existing deterministic search remains usable independently.

The checkout never installs runtime packages or fetches artifacts. The development host
had no approved model bundle and denied the namespace probe. Tests cover refusal paths and
deterministic retrieval. Learned execution, ranking performance and host resource usage
remain unmeasured.
