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
3. A `RunOptions.open` function that starts the runtime and returns a gateway with a `LoopbackAdapter`. Its concurrency must be at least the cell's, or latency includes queueing.
4. The holdout protocol from [#6](https://github.com/GeneratedArt/model/issues/6), before any qualification claim.

## Protocol

- The matrix is candidate × runtime × quantization × context (4k, 16k, 32k) × concurrency (1, 2, 4) × cold or warm.
- A warm cell runs 3 warm-ups and then 20 measured requests. A cold cell needs a fresh runtime start and has no warm-ups.
- Each request has one attempt. Failures stay in the rows and count against acceptance and tool-call validity.
- A cell stops at the memory floor, when the runtime disappears, or when a warm-up fails. It also stops when a request is refused before a model runs, or when the model that answers is not the pinned revision and weights. A stopped cell keeps its raw rows and gets no summary or passing receipt.
- Memory is read from before the runtime starts until after the last request. One failed reading makes the cell's memory unknown.
- A candidate's other text routes are planned but blocked as `same_workload_as_first_route`, because they would repeat the same probe.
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
- Latency covers all 20 requests, and a failure counts as never finishing. With two or more failures there is no p95.
- Decode speed needs token counts from the runtime. Without them it is null, never estimated.
- Acceptance has a 95% Wilson interval. With 20 requests, 20 of 20 still only shows at least 84%.
- `compare` groups cells by route, context, concurrency, phase and evidence class, then lists Pareto choices, dominated cells and exclusions with reasons. Unified, discrete and plain system memory are never ranked against each other.
- `decideCapacity` answers for one context size and one kind of memory. It uses observed warm cells only, and needs measured rendering memory, no swap growth and a safety margin. A discrete accelerator also needs spare VRAM for rendering. Without measurements it answers `hardware_blocked`.
- Host memory is read on Linux, and VRAM through `nvidia-smi`. Apple unified memory has no reader yet, so macOS cells would be excluded as `memory_not_measured`.
