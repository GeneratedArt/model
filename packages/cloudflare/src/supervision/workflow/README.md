# Incident workflow

Owned by [#103](https://github.com/GeneratedArt/model/issues/103). Takes one incident from its first receipt to a simulated repair. A different principal does each part, and people decide at the checkpoints. Everything here is synthetic. It has no way to push, merge or change a provider, and nothing in this repository can post an issue.

```bash
node packages/cloudflare/test/supervision/workflow/measure.ts
```

## The way of an incident

| Step                       | Role     | Then                     | Refused if                                                                                                                                                                          |
| -------------------------- | -------- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `open`                     | observer | `open`                   | the environment is not development or preview, or a receipt has expired                                                                                                             |
| `diagnose`                 | observer | `diagnosed`              | there are fewer than two hypotheses, or one cites evidence the incident lacks. With no leading one, a person decides                                                                |
| `plan`                     | planner  | `planned`                | a step is about another resource, has no way back, is not in the manifest or is riskier there than the plan says, or the repository is not open. `website` and `platform` never are |
| `takeBranch`               | executor | `branch_ready`           | somebody else holds one of the files                                                                                                                                                |
| `submit`                   | executor | `in_review`              | the patch touches a file that the plan does not name                                                                                                                                |
| `review`                   | reviewer | `reviewed`               | the reviewer had a part in the change, a check did not pass, or the branch has moved. After a rejection the patch can be changed                                                    |
| Approval, outside the flow | person   |                          | the approval gate decides. It is bound to the digest from `approvalFor`, used once and has an end                                                                                   |
| `execute`                  | executor | `executing`, then an end | the approval, the receipts, the risk or the branch are no longer good, or the executor is not simulated                                                                             |

A principal has one role. Whoever shaped a change cannot review it, also after a change of role. A new plan drops the patch and the review of the old one, and a new diagnosis also drops the plan. The old branch goes back when the next one is taken, and the work in it is given up.

Another sighting brings its receipts along. They replace the ones that have expired. A receipt that comes back with other dates is refused. If a receipt behind the leading hypothesis is gone, the incident has to be diagnosed again before it can go on.

The ends are `resolved`, `recovered` and `needs_person`. A failed step or check runs the recovery, last step first. The reason with `needs_person` says why:

| Reason                           | What to do                                                                                                                    |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `cause_not_decided`              | Collect the evidence that the hypotheses ask for and report the incident again                                                |
| `approval_withdrawn`, `stopped`  | Look at the log for the steps that ran. No recovery ran, because its permission is gone too                                   |
| `risk_changed`                   | The manifest calls the next step riskier than the approved plan does, or no longer has it. Nothing more ran, also no recovery |
| `step_result_unknown`            | Read the resource. The step may have taken effect and was not repeated                                                        |
| `check_not_known`                | Run the check by hand. A check that was skipped has not passed                                                                |
| `recovery_failed`, `interrupted` | Restore the resource by hand from the plan                                                                                    |

## Issues

`draft` returns the text of an issue. Text from people and models is made harmless in it: no mentions, links, HTML or Markdown. The same fingerprint twice is one incident with one draft, and an issue that is already known is kept.

`publishDraft` refuses unless the host supplies an `IssuePort`. The host has none by default and this repository has no implementation. The port needs its own permission and an approval of the exact text. An approval of a cloud change does not count for it. A request whose answer was lost is never sent again.

A repository change is a third thing. `orchestratorBranches` takes the lease of a task that somebody added to the [orchestrator](../../../../orchestrator/README.md) before, and uses the patch digest from there. Its review, promotion and merge stay with the orchestrator and GitHub.

## Log

Each step is an event in a hash chain, stored before it counts. If it cannot be stored, the step does not happen. `new Workflow(ports, events)` rebuilds the state and refuses a log with a gap, an edit or another project. The end of the log can be cut off without notice, so the store has to prevent that.

After a crash, `settle` reads what the started steps did and runs none again. An approval stays used. If all steps took effect and the check fails, `settle` runs the recovery. The approval and the risk are read again before every step, on the way back too, and `stop` works during both.

Every event, view and draft says that it is synthetic. The log holds the hypotheses and plans as written, so it is private.

## For agents

`workflowAdapters` gives two tools to the connector: `submit_change_for_review` and `execute_remediation`. There is no tool for a review, an approval or a stop. The tools `create_incident_report` and `create_remediation_plan` belong to #90 and #93, and their results are the input here.

## Limits

- The executor, the approval gate and the evidence are stand-ins until #75, #83, #88, #90 and #93 are merged. Only the orchestrator is the real one, in one test.
- The results of required checks come from the reviewer. They are not yet read from CI receipts (#49).
- Who a principal is comes from the host. Nothing here proves it.
