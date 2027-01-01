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
- A cell stops at the memory floor, when the runtime disappears, or when a warm-up fails. It also stops when a request is refused before a model runs, or when the answer does not come from the planned runtime with the pinned revision and weights. A stopped cell keeps its raw rows and gets no summary or passing receipt.
- Memory is read from before the runtime starts until after the last request. One failed reading stops the cell, because nothing would enforce the floor. With the floor set to zero the cell goes on with its memory unknown.
- The runtime name, revision and weights digest are what the operator configured. A runtime confirms only the model's name, so results call them `declaredModel`. Check the weights files against the digest before a run.
- An answer that breaks the tool schema or cannot be parsed counts as a failure of the model. It is not taken for a lost runtime.
- If the last requests time out, the cell stops as `unresponsive`. A slow model and a hung runtime cannot be told apart from here.
- `closed: false` in a result means that nobody knows whether the runtime is down: it failed to start or to stop, or took over 30 seconds to stop. Stop it by hand before the next cell.
- A candidate's other text routes are planned but blocked as `same_workload_as_first_route`, because they would repeat the same probe.
- Lookup prompts are unique from their first line across requests, cells and runs, so a cached prefix cannot help. The result records the seed.
- A cell stops as `misconfigured` if a prompt fills less than three quarters of its target, by the runtime's own count. Without a count it completes but cannot qualify.
- Only the first request of a cold cell meets a cold runtime. It is reported as `firstRequestMs` and is what cold cells are compared by.

## Workloads

| Route                                                      | Task                                                              | Accepted when                    |
| ---------------------------------------------------------- | ----------------------------------------------------------------- | -------------------------------- |
| `code`, `creative_code`, `shader`, `reasoning`, `research` | Find one symbol in a listing sized to the context and call a tool | The single call is exactly right |
| `vision`                                                   | Count white squares in a generated PNG                            | The reply is exactly the number  |
| `embedding`, `reranking`                                   | Match a query to its passage among five                           | The match ranks strictly first   |

The matching task has only eight queries and the vision question never changes, so those requests repeat and their Wilson interval is too narrow.

These are capacity probes with exact answers. They do not show engineering or artistic skill, and passing them does not qualify a specialist.

## Reading the results

- Time to first token includes transport and the first decode step. Prefill speed is derived from it, so it is slightly low.
- Latency covers all 20 requests, and a failure counts as never finishing. With two or more failures there is no p95.
- Decode speed needs token counts from the runtime. Without them it is null, never estimated.
- Acceptance has a 95% Wilson interval. With 20 requests, 20 of 20 still only shows at least 84%.
- `compare` groups cells by machine, route, context, concurrency, phase and evidence class, then lists Pareto choices, dominated cells and exclusions with reasons. Unified, discrete and plain system memory are never ranked against each other.
- Decode speed is meaningless for a runtime that buffers a tool call and sends it at once.
- Reading memory and building prompts share the event loop with the requests. In review they held it for about 2 ms per reading and 8 ms per 32k prompt.
- `decideCapacity` answers for one machine, context size and kind of memory. It uses observed warm cells only, and needs measured rendering memory, no swap growth and a safety margin. A discrete accelerator also needs spare VRAM for rendering, taken from the fullest device. A configuration that crashed, timed out or hit the memory floor in any observed result does not qualify. Without measurements it answers `hardware_blocked`.
- Host memory is read on Linux, and VRAM through `nvidia-smi`. Any other accelerator, integrated ones included, makes memory unknown. Apple unified memory has no reader yet, so macOS cells would be excluded as `memory_not_measured`.

## One-cell fixture preflight

`planFixturePilot(selection, trustedProfile)` checks an explicitly selected warm 4,096-context cell at concurrency one against an injected synthetic host profile. It uses the unchanged matrix rules and also requires runtime version, tokenizer, licence evidence, device profile and approved precision. Preflight returns a plan or stable blockers. It opens no runtime. `runFixturePilot` feeds the selected cell into the existing virtual-clock harness with the pinned fixture identity. The default CLI remains unauthorized. Observed precision comparisons still require #183/#185, approved weights and matching fixtures.

## Matched model evaluation

`node bench/inference/src/cli.ts recommend` prints the checkout's candidate and method inventory. Every real row in this inventory is `not_run`, including named model candidates, creative-code repair, the two Wan conditioning modes and adapter specialization. The matrix emits no winner.

`runPrecisionStudy(study, ports)` runs one warm condition across approved 4-bit, 8-bit and reference configurations. The operator pins the machine, runtime version, tokenizer, corpus/workload, evaluator and each weights digest. `authorize` checks the digest of the complete study against trusted host approvals, including verified artifacts and offline execution. Missing or unsupported arms stay blocked. Each retained arm gets three warmups and twenty measured tasks with identical prompts across precisions. Use a fresh registered seed per repeat. Even and odd repeats reverse the arm order to expose thermal and cache effects. An unconfirmed teardown blocks later arms.

`runCell` still uses the established capacity probes by default. A host may inject a held-out workload and use `specialistTask` to bind a creative code, repair, reasoning or vision observation to the exact output, fixture, rubric and evidence class. Independent compiled/rendered checks must come from an approved evaluator or sandbox. A model's own claim to have compiled or satisfied a prompt is insufficient. Use the existing `toReceipt` artifacts for sanitized per-request rows. Include the study digest, derived comparison and independent evaluator receipt with the run record. Keep the underlying private prompts and captures outside Git.

A precision recommendation requires observed and independently verified pairs, measured latency and memory, a reference with accepted work, and regressions at or below the preregistered loss ceiling. A candidate must use less peak memory with no p95 regression. This is eligibility for that matched condition. Use the existing capacity decision to account for simultaneous rendering headroom before adopting a configuration.

Run `python3 -B bench/inference/media_evaluation.py` for deterministic paired RGB fixture comparisons. The baseline uses editable procedural geometry and the candidate lane runs the synthetic port. The script runs both image sizes and both video conditioning modes, checks captured bytes before scoring and keeps raster editability, motion and intent checks separate. It reports null model recommendations and no independent preference.

See the [issue progress and reproduction record](EVALUATION-EVIDENCE.md).
