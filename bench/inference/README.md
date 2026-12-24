# Inference benchmark

Measures local model configurations and decides capacity from observed results only. Owned by [#12](https://github.com/GeneratedArt/model/issues/12).

**No model has been measured.** Every real cell is blocked. The harness has run only on virtual time with scripted answers.

```bash
node bench/inference/src/cli.ts plan
```

```bash
node bench/inference/src/cli.ts synthetic
```

`plan` lists why cells cannot run. `synthetic` exercises the harness with made-up timings and says so.

## What is still needed

1. An operator authorizes a specific machine.
2. For each candidate: revision, licence, weight digests, supported runtimes and context, each from a named source. All are null in `CANDIDATES` today.
3. A `RunOptions.open` function that starts the runtime and returns a gateway with a `LoopbackAdapter`. Its concurrency must be at least the cell's, or queueing is measured too.
4. The holdout protocol from [#6](https://github.com/GeneratedArt/model/issues/6), before any qualification claim.

## Protocol

- The matrix is candidate × runtime × quantization × context (4k, 16k, 32k) × concurrency (1, 2, 4) × cold or warm.
- A warm cell runs 3 warm-ups and then 20 measured requests. A cold cell needs a fresh runtime start and has no warm-ups.
- Each request has one attempt. Failures stay in the rows and count against acceptance and tool-call validity.
- A cell stops at the memory floor, when the runtime disappears, or when a warm-up fails. A stopped cell keeps its raw rows and gets no summary.
- Prompts are unique from their first line, so a cached prefix cannot help.

## Workloads

| Route                                                      | Task                                                              | Accepted when                    |
| ---------------------------------------------------------- | ----------------------------------------------------------------- | -------------------------------- |
| `code`, `creative_code`, `shader`, `reasoning`, `research` | Find one symbol in a listing sized to the context and call a tool | The single call is exactly right |
| `vision`                                                   | Count white squares in a generated PNG                            | The reply is exactly the number  |
| `embedding`, `reranking`                                   | Match a query to its passage among five                           | The match ranks strictly first   |

These are capacity probes with exact answers. They do not show engineering or artistic skill, and passing them does not qualify a specialist.

## Reading the results

- Time to first token includes transport and the first decode step. Prefill speed is derived from it, so it is slightly low.
- Decode speed needs token counts from the runtime. Without them it is null, never estimated.
- Acceptance has a 95% Wilson interval. With 20 requests, 20 of 20 still only shows at least 84%.
- `compare` groups cells by route, context, concurrency, phase and evidence class, then lists Pareto choices, dominated cells and exclusions with reasons.
- `decideCapacity` uses observed warm cells only. It needs measured rendering memory, no swap growth and a safety margin. Otherwise it answers `hardware_blocked`.
- Host memory is read on Linux, and VRAM through `nvidia-smi`. Apple unified memory has no reader yet, so macOS cells would be excluded as `measurement_missing`.
