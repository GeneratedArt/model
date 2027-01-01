# Specialization experiment analysis

Issue #206. The dry analysis pairs five baselines per held-out task under one model digest, seed, context and latency budget. It expects separately scored records and compares a preregistered candidate and incumbent. Grouped bootstrap intervals give each source lineage equal weight. Missing resource measurements stay unknown and a critical failure blocks promotion. The synthetic rows exercise the decision logic without supporting an upgrade recommendation.

```bash
python3 -B -m unittest discover -s research/specialization
```

The tests cover deterministic gain and null runs, copied input and render fingerprints, invalid rights, mismatched model revisions and tiny cohorts. Proposal validation checks that training examples are eligible training rows and that the approved base can be restored. It makes no changes to the model.

A real study needs #200 partitions, independent normalized and perceptual similarity evidence, #204 rights verification, #195 tasks, local #183 inference and independent evaluation under #6 and #37. Provide one immutable model, dataset and scorer identity per run. Keep private inputs and detailed reports outside the checkout. The Python fixture module has no network or training entry point. Roll back by continuing to use the current baseline.

Run the versioned synthetic manifest from the checkout root with
`python3 -B research/specialization/cli.py research/specialization/fixtures/synthetic.json`.
It exercises all five arms and reports `insufficient-evidence`. A malformed manifest is refused with exit status 2. An observed promotion recommendation also requires an injected independent verifier. The CLI has no such verifier and cannot promote a result.

A study can pre-register `prompt_specialized` and `approved_adapter` in `optional_arms`. Both require paired outcomes for every held-out task under the original conditions. The adapter arm uses an already approved checkpoint pinned by a digest distinct from the base. The runner contains no training or download path. The identity of an observed study must also bind the partition revision, evaluator, runtime, tokenizer and per-arm plan before independent verification can support an experiment request. A missing pin leaves the result at insufficient evidence.
