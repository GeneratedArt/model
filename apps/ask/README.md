# Repository questions and answers

Answers engineering questions about one indexed revision of a repository, with the exact lines behind each statement. Owned by [#14](https://github.com/GeneratedArt/model/issues/14).

```bash
node apps/ask/src/cli.ts --repo ../website "Why are preview renders incompatible between the API producer, the renderer and the capture worker?"
```

It reads a local Git object database and has no network code. No language model is involved: a statement is a finding from [`repo-graph`](../../packages/repo-graph), a relation in its graph, an approved lesson from [`memory`](../../packages/memory), or a word-for-word quote.

## Status: below target

It is good at the cross-component faults that `repo-graph` analyses and at showing where to look. **It is not yet a dependable answerer of free questions.** The target in #14 is 45 of 50 independently accepted. A held-out run missed it: 36 of 50 at most. It usually finds the right code and quotes it, but it does not work out the value that was asked for.

## Guarantees

- **Permission first.** Purpose and project are checked on every call, including cached ones. A policy that throws is a refusal.
- **One project, one revision.** An unindexed revision is an error, never a nearby one.
- **Checkable citations.** `verify` recomputes the digest of the answer and of every cited line range, compares quotes with those lines, and looks lessons up in memory.
- **Lessons keep their standing.** Only lessons of the same project and repository are used, and none that is more restricted than the project. A lesson that records an unknown makes the answer `partial`.
- **No borrowed identity.** The command line answers as `GeneratedArt/website` only for a commit in the same history as the audited one, and says when the commit is newer than that. Any other repository needs its own `--repository` and `--repository-id`, and cannot use the website's. For those it trusts what it is told, and marks the citations private. A local commit on top of the audited one also counts as the website, so check the commit SHA against GitHub if it matters.
- **Honest status.** `answered`, `partial` (related evidence only) or `abstained` with a reason. Every answer lists its uncertainty and what is unresolved.
- **Source text is data.** Instructions inside a document can be quoted and are never followed. Quoted lines are marked, and control characters are shown as codes.
- **Revocation reaches the cache.** The lessons in force are part of the cache key.
- **Bounded and repeatable.** Passages enter in rank order until the budget is spent. The same input gives the same digest.

`answered` means the evidence matched well. It does not mean a reader accepted the answer. When an answer holds only quotes, it says that nothing was concluded from them.

## Evaluation

Website revision `363e142f`. "Cites" is the share of answerable questions where a citation overlaps a right location. "All" needs every right location. "Mentions" looks for literal strings a right answer would show. "Declines" is the share of unanswerable questions not marked `answered`. "Wrongly" is the share of answerable questions not marked `answered`. These are automatic checks and no person has judged the answers.

**Held-out set** (50 questions, 45 factual and 5 that the repository cannot answer). Written, kept private and judged by Session 06, which wrote none of this package. Run once on `5f3a199` with the default variant. The cohort is `sha256:a24be2f0…`, frozen before the run.

| Reading                                                                      | Factual, of 45 | All, of 50 |
| ---------------------------------------------------------------------------- | -------------: | ---------: |
| The expected value appears anywhere in the output, and a right line is cited |             32 | at most 36 |
| A right line is cited, whatever the answer says                              |             40 | at most 44 |

**The target is not met on either reading.** The largest group of failures quotes the right code but never states the value, often a count or something computed. Five factual answers cite no right line, and one of the five unanswerable questions was marked `answered`. The answer key has one author and no second reader. The set is spent: changed code needs a new one.

**Blind set** ([fixture](fixtures/blind-questions.json), 32 answerable and 8 not). Written from the website source by a separate agent, and run once on the code frozen at `982dcd7`. Later fixes, to how "How is X deployed?" is read and after a code review, left these scores unchanged. Its questions and answers are public here, so from now on it is a development set.

Session 06 also asked eight other questions about live state that were wrongly marked `answered`. They are now declined, along with paraphrases of the same kind. Those changes were made after the held-out run.

**Live state is judged on wording alone, and that errs both ways.** The first version of these rules declined ordinary code questions such as "Did the last migration add a column?", which none of the sets showed. The rules now leave out questions that name a part of the code. When the wording only suggests live state, or a condition makes it unclear ("Is the API down while we migrate?"), the source lines are still shown, marked `partial`. The price is that some live questions which the first version held back are now marked `answered`, because they name a part of the code. In a check by Session 06 before the last change, 14 of 26 new live questions were marked `answered`. [`fixtures/live-state.json`](fixtures/live-state.json) has ordinary, unclear and live questions, and a test fails when one lands on the wrong side. The author wrote the list and tuned the rules on it, so it shows a later change and proves nothing about new wordings.

| Variant            | Recall@5 |  MRR | Cites |  All | Mentions | Declines | Wrongly | p95 ms |
| ------------------ | -------: | ---: | ----: | ---: | -------: | -------: | ------: | -----: |
| `lexical` (FTS5)   |     0.60 | 0.53 |  0.50 | 0.41 |     0.41 |     0.63 |    0.16 |     16 |
| `graph`            |     0.54 | 0.45 |  0.56 | 0.47 |     0.41 |     0.63 |    0.16 |     13 |
| `vector`           |     0.41 | 0.30 |  0.31 | 0.28 |     0.31 |     0.88 |    0.22 |     32 |
| `rerank` (default) |     0.64 | 0.52 |  0.53 | 0.50 |     0.53 |     0.63 |    0.09 |     18 |
| `hybrid`           |     0.65 | 0.49 |  0.56 | 0.53 |     0.56 |     0.75 |    0.09 |     33 |

`rerank` was made the default on the development set. `hybrid` did slightly better here, by one question on most measures, which is too little to decide on. The default was not changed after seeing this.

**Questions used for tuning** (`rerank`). These scores are optimistic.

| Set                                                                           | Cites | Mentions | Declines |
| ----------------------------------------------------------------------------- | ----: | -------: | -------: |
| [Development](fixtures/dev-questions.json), 30, by the author of this package |  0.96 |     0.91 |     1.00 |
| [Second set](fixtures/second-questions.json), 30, first run while still blind |  0.38 |     0.17 |     0.67 |
| Second set, after changes made in response to it                              |  0.83 |     0.71 |     0.83 |

The first blind run of the second set exposed the gap between the author's wording and other people's. The response was a general vocabulary, wider quotes and softer handling of unknown words. The fall from 0.83 to 0.53 on the third set shows how much of that gain was fitting.

**Embeddings.** `vector` uses hashed character n-grams with TF-IDF, not a neural model. One local neural model was tried through the `embed` option, outside the repository: Universal Sentence Encoder Lite (`@energetic-ai/model-embeddings-en` 0.2.0, Apache-2.0). On the second set it cited a right location for 0.13 of questions against 0.50 for n-grams, and `hybrid` did not gain. Stronger code or text embedding models were not reachable from the build environment, so this says nothing about them.

```bash
node apps/ask/src/cli.ts --repo ../website --evaluate apps/ask/fixtures/blind-questions.json
```

## Not done

- The target of 45 of 50. No panel read the held-out answers, because no reading could reach 45.
- No local language model writes or checks the answers. That needs the gateway (#11) and approved weights. Stating a value that no single line contains probably needs one.
- The blind set is now published here, so a future tuning round needs a new one.

## Scoped retrieval and exact facts

Supply a `SourcePolicy` to check the repository ID, revision, purpose, and current epoch
before loading any excerpt. The scoped mode builds its context from authorized paths
and rechecks authority before returning. It uses no retained answer or embedding cache.
The CLI reads a locally authorized mirror and binds it to its explicit repository identity.

```sh
node apps/ask/src/cli.ts --repo . --repository GeneratedArt/model --repository-id 1510083655 --ref <full-sha> --fact '{"kind":"symbol","name":"readGitHubArchive","path":"packages/repo-graph/src/github.ts"}'
node apps/ask/src/cli.ts --repo . --repository GeneratedArt/model --repository-id 1510083655 --ref <full-sha> --native-retrieve fusion "shader binding"
```

Structured queries cover symbols, bindings, declared routes and route-local middleware,
migration columns, workflow needs, exact constants, and bounded arithmetic over named
constants. A route result describes its declaration. Contradictory matches, unsupported
operands and missing facts abstain. Each returned result verifies the selected values
against the immutable cited source. `verifyFact` recomputes the receipt with current rights.
`changes` accepts repository-scoped history and validates referenced blobs before returning an
indexed timeline. Quote-only legacy answers are marked partial.

The native retrieval experiment is opt-in. The existing lexical and rerank defaults remain
available. No approved embedding model or independent 45-of-50 cohort was available for
this revision. Use the same permissions when replaying earlier results or rebuilding a
snapshot.

Explicit source questions about named values, symbols, SQL columns, workflow jobs, route guards
and shader bindings use the deterministic fact service. Ask about the value of WIDTH in an
exact filename. A recognized question with ambiguous or missing evidence abstains. The answer
verifier reruns the question under the permitted revision and compares each complete claim
before validating the cited bytes. For scoped or private answers, provide the current purpose
and time to verification.

Run `--fact '<fact query JSON>' --compare-fact <earlier-commit>` for a revision difference.
Both sides need their own permission and citation. A missing side leaves the change unresolved.
Use `--history <approved-observations.json> 'issue #12'`, `'PR #4'` or a path term to
find linked observations in the local index. This surface returns the recorded issue references
and PR dispositions. It checks indexed source blobs for the cited sides of a change and
preserves the distinction between an approved PR observation and code at an exact revision.

`node apps/ask/test/measure-grounding.ts` measures a 20-question public authored synthetic
suite, including exact fact, refusal, symbol-path and byte-digest checks. Pass a pinned local
Model checkout as its first argument to run the same suite against the earlier implementation.
The independently held-out threshold remains 45/50.

## Local learned retrieval

The opt-in modes `dense`, `learned-fusion`, `rerank-10` and `rerank-25` require an
[approved ONNX CPU installation](../../native/python/retrieval/README.md). Provide a local
approval with `--retrieval-approval <file>`. The approval pins the repository ID, revision,
classification, purpose, exact file selection, runtime and model artifacts. The worker
receives only selected passages and returns checked source locations. Retrieval refuses to
produce a learned receipt when the runtime, scope, isolation or artifacts are unavailable.

Add `--grounded-native` to an explicit native mode to resolve supported deterministic claims
first. Other questions return related evidence with a partial status or abstain. A similarity
score provides a retrieval signal. Exact citations and a verified declaration support a fact.
Named file questions reparse the cited bytes for factual values. History search considers
observations through the authorized query time. Workflow documentation distinguishes a
missing path in a complete tree, a file with an unresolved workflow declaration, an excluded
file and a path outside the selected archive.

Run the matched public development study from the repository root:

```sh
node apps/ask/src/cli.ts --repo . --repository GeneratedArt/model --repository-id 1510083655 \
  --ref 317ae0fb701d434f0772140c1d48c621409805da \
  --retrieval-study apps/ask/fixtures/model-retrieval-development.json
```

All arms use an identical bounded corpus and at most five returned non-overlapping passages.
The report gives Recall@5 over labeled spans, MRR@5 across cases with labeled spans, citation
readback accuracy, labeled span precision, and p95 end-to-end search time including worker
startup. Grounded results give exact claims, unsupported claims and expected abstentions.
Unqualified arms report `NOT_RUN` or `INCOMPLETE`; use a separately approved profile to
measure learned arms. The public development questions exercise six files at their pinned
revision. They are suitable for regression checks and tuning.

An independent evaluator can supply a cohort outside Git with `split: "external-held-out"`,
a matching `--ref`, and `--held-out-digest sha256:<hex>` recorded before execution. Use
the same JSON structure as the public cohort. Freeze the candidate revision, rubric and
questions before running. The CLI outputs aggregate metrics and never indexes the questions
or gold labels. The evaluator still needs to judge support and review the exact candidate
revision independently. The 45/50 gate stays in force.
