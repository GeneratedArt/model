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

## Role-specific decisions

The [public study charter](fixtures/role-charter.json) covers creative coding, shader repair,
mathematical art, neural fields, procedural growth, visual analysis and repository engineering.
It predeclares an evaluation question, a primary metric, a minimum meaningful difference and an
acceptance target for each role. These are development criteria. An independent evaluator supplies
fresh private families and confirms the design before collecting outcomes.

A version 2 study records the role on every sample and pins the exact repository revision, rights and
similarity receipts, evaluator, runtime, artifact, tokenizer, partition and arm definitions. The
arm plan identifies prompt templates, retrieval corpus and restrictions, tool versions, allowed
operations and any approved prebuilt adapter. Fix the seed, token limit, time and peak-memory
budget in the same design for all arms. The deterministic arm uses no model. The same task input and
rubric apply to every arm. Collect outputs through the existing gateway and independently validate
them against the task rubric through the evaluator. The analyzer accepts outcomes and never invokes
inference or executes generated artwork. Use the existing sandbox for candidate code.

The comparisons report every paired contrast and grouped 95% bootstrap intervals. Grouping joins
shared projects, algorithm families, lineages and exact normalized fingerprints. Treat secondary
contrasts as exploratory. A test loss of source authorization, learned-model pin, matched request,
scorer integrity or split integrity must fail the injected verifier. That verifier must check
revisions, current purpose rights, the private cohort and near-duplicate decisions against their
authoritative sources. A submitted JSON field does not confer any of this authority. Missing
independent verification or incomplete peak-memory evidence leaves the recommendation unresolved.

The optional experiment check requires at least eight independent groups and an observed deficit
with the upper confidence limit below the role target for every budget-compliant, safe alternative
without a trained adapter. A critical failure in any arm blocks this justification. A baseline meeting
the target can be retained. Use the domain report to investigate any intervening uncertainty.

## Dry LoRA and distillation configurations

[Example configurations](fixtures/proposal-configurations.json) use fixture digests and dimensions.
The proposal validator checks training-only sample IDs, role, the exact restorable base and a
local checkpoint policy. LoRA uses target matrix dimensions and rank. Distillation pins the teacher
and a distinct student, and budgets its declared trainable parameters. Both estimate a floor of
resident model bytes plus an activation allowance plus 16 bytes per trainable parameter. The estimate
models bfloat16 parameters and gradients plus FP32 master parameters and two Adam moments. It
requires separate measured headroom for allocator overhead, device fragmentation and backend-specific
buffers. For distillation, budget the approved teacher in resident bytes when teacher and student
share a device and include any cached logits in the workload budget.

`assess_proposal` returns the review disposition and the estimate. A result of
`request-experiment` requests a separate review. The configurations cannot launch training,
download weights or create checkpoints. A future approved run must keep candidate state in local
private storage with exact artifact and data lineage, honor withdrawal, and restore the pinned base
and original prompt, retrieval and tool configuration on rollback.

A dry success is the seeded synthetic comparison with a stable positive interval and
`insufficient-evidence`. Stale authority, cross-partition duplicates and an undersized reservation
exercise refusals. Keep the existing analytic or validated-tool baseline while model evidence is
missing.
