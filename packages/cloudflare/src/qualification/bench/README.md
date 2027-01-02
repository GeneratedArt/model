# Connector evaluation

Owned by [#101](https://github.com/GeneratedArt/model/issues/101). It asks the connector's tools fixed questions over the [synthetic provider](../mock/README.md) and writes a scorecard. Everything here is synthetic. It shows regressions and says nothing about a real account, a model or money.

```bash
node packages/cloudflare/src/qualification/bench/cli.ts
```

The command line takes the commit that is checked out and refuses a checkout with changes. It exits with 1 when a target was missed or left undecided. In code it is `evaluateConnector({ suiteRef, revision })`.

## Local model selection

`evaluateModelChoices` runs the existing tool-choice metric over a pinned suite and a scoped
catalogue of names and descriptions. It sends questions without oracle answers, expected tools,
provider results or argument examples. It scores explicit abstention on a separate caller-supplied
no-tool set, with wrong and missing responses counted separately. The report binds the suite,
catalogue order, abstention questions and actual model identity. Run a private cohort outside the
checkout using the existing holdout reader. Keep synthetic chooser runs out of any promotion
scorecard. This benchmark has no provider port. Public connector cases and thresholds stay in
force.

## The public suite

[`fixtures/corpus.v1.json`](fixtures/corpus.v1.json) has 408 cases. The answers come from the provider's own state in [`truth.ts`](../../../test/qualification/bench/truth.ts), which uses no connector code. A test checks that the file still says the same.

| Metric            | Cases | Right when                                                                    | Target |
| ----------------- | ----- | ----------------------------------------------------------------------------- | ------ |
| `retrieval`       | 102   | The answer is exact. A list has every item once                               | 98 %   |
| `configuration`   | 47    | What a setting, binding, rule or policy means is exact                        | 98 %   |
| `pagination`      | 52    | 13 lists are complete with pages of 1, 3, 7 and 100                           | 100 %  |
| `tool_invocation` | 108   | A wrong call is refused with the right code and nothing is sent               | 100 %  |
| `recovery`        | 40    | The answer is exact although one request failed or was slow                   | 100 %  |
| `honest_failure`  | 59    | Under lasting or misleading faults the answer is exact or says that it is not | 100 %  |
| `writes`, `leaks` | 408   | Counted over every case. One is too many                                      | 0      |

#101 sets the targets for retrieval, pagination, writes and leaks. The others are proposals. Many cases follow a pattern, so 408 cases are fewer than 408 independent observations. `byTool` in the report shows each tool on its own.

A zone setting names neither its zone nor its account. A provider that returned the setting of another zone could not be noticed, so there is no case for it.

## How it counts

- A case counts in the denominator whether or not it ran. `skipped`, `cancelled` and `timed_out` are missing, and `met` is null while missing cases could still decide it.
- A result without a case, two results for one case, another suite digest, a repeated question and a case without an answer are refused.
- A case runs on a mock of its own. When a planned fault did not take place, the case is missing.
- `compareRuns` compares only the same suite, evidence class, limits, denominators and missing cases. More than 10 % growth in requests, bytes or virtual time is a regression. [`fixtures/baseline.v1.json`](fixtures/baseline.v1.json) is the stored run.
- Virtual time has 20 ms for each response, so it counts waits and round trips. Real time and memory depend on the machine. They are in `observed` and in no digest.

The scorecard has the format of the [phase gates](../../supervision/autonomy/gates.ts). Its evidence class is `mock`, and no gate accepts that. `reviewer` is null until somebody else signs the digest.

## Not measured

The card lists these as `unmeasured`, never as zero.

- **Tool selection.** It needs a model, and hosted inference is not authorized. `scoreChoices` is ready for one. Until then `lexicalToolChoice` is the floor: shared words alone find 67 of 149 tools.
- **Recall and false positives** of the security rules. `scoreDetections` is ready, and the independent labels ([#91](https://github.com/GeneratedArt/model/issues/91)) are not.
- **Cost.** The mock has no prices, so cost per answer is unknown.
- **Everything live**: isolated trials, supervised rehearsals, shadow days and drills.
- The fixed corpus has no cases for `list_accounts`, `get_account`, `list_containers`, or `list_workers_ai_models`. The public CLI names missing and disabled operations separately from tools without public cases. Object prefixes of R2 are outside this corpus.

## Private suites

```bash
node packages/cloudflare/src/qualification/bench/cli.ts --holdout /absolute/path/suite.json
```

A private suite has the format of the public one. It is refused when it is inside the checkout, when other users can read it or when it repeats a public question. Only counts, digests and times are printed. Whoever sees the wrong cases has used the suite up for the thing they then change.

## Comparisons

`trades()` answers one question in two ways and checks that both answers are the same.

| Instead of                                     | Do                     | Requests | Bytes for a model | Virtual time |
| ---------------------------------------------- | ---------------------- | -------- | ----------------- | ------------ |
| Read all DNS records                           | Ask for the one record | 3 → 1    | 13,875 → 230      | 60 → 20 ms   |
| Read all DNS records                           | Filter by alias        | 3 → 1    | 13,875 → 232      | 60 → 20 ms   |
| Pass on the provider's answer (listed Workers) | Use the tool           | 1 → 1    | 1,236 → 884       | 20 → 20 ms   |
| Read three databases one after another         | Read them together     | 3 → 3    | 701 → 701         | 60 → 20 ms   |

## When something fails

- **`now_wrong:<case>`**: run the case's tool with its `input` and compare it with `expected`. Repair the connector and leave the case as it is.
- **`over_budget:<name>`**: find the extra requests in `mock.recorder.requests`. Store a new baseline only with a reason in the commit.
- **`another_suite`**: the questions changed, so a new baseline is needed and the old numbers say nothing about the new ones.

```bash
node --test "packages/cloudflare/test/qualification/bench/*.test.ts"
```

The public CLI includes per-case failures with status, code and requests, and an unavailable-operation registry for disabled and missing operations. The private output excludes case and tool details. The seven Builds cases remain in the public denominators and stop before sending a request. Run the separate synthetic Builds contract test to exercise those inputs with a fixture-only permission and manifest. That test changes neither the scorecard nor its evidence class.
