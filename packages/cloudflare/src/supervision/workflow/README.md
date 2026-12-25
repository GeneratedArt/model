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

The ends are `resolved`, `recovered` and `needs_person`. For bare steps, a failed step or check runs the recovery, last step first. The reason with `needs_person` says why:

| Reason                           | What to do                                                                                                                    |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `cause_not_decided`              | Collect the evidence that the hypotheses ask for and report the incident again                                                |
| `approval_withdrawn`, `stopped`  | Look at the log for the steps that ran. No recovery ran, because its permission is gone too                                   |
| `risk_changed`                   | The manifest calls the next step riskier than the approved plan does, or no longer has it. Nothing more ran, also no recovery |
| `step_result_unknown`            | Read the resource. The step may have taken effect and was not repeated                                                        |
| `check_not_known`                | Run the check by hand. A check that was skipped, or that has two answers, has not passed                                      |
| `recovery_failed`, `interrupted` | Restore the resource by hand from the plan                                                                                    |

## Cloud plans

A plan can name a whole plan of the [change planner](../../change/planner/README.md) in `cloudPlan`. The host connects it with `plannedChanges(ports)`. The planner keeps the exact requests, checks the state before each one, reads the effect back and never sends one twice. Without a `cloudPlan`, the bare steps are only simulated.

- The executor asks the change planner for the plan, because an approval is only good for the one who asked. The planner role names that plan here. Steps and recovery are filled in from there. The risk has to be the same.
- It is refused if it was tried, has expired, undoes another plan, belonged to another incident in this log, touches another resource or has a step without a way back. It ends after an hour. Then a new plan and a new review are needed.
- The person approves the digest of the cloud plan, with its exact requests and its own end. That approval does not name the patch, and it stays good if the patch is replaced. The patch and the plan together are what the reviewer accepted, and `execute` refuses if either has changed.
- The approval gate keeps the approver and the executor apart. It does not know who planned or reviewed, and the workflow does not learn who approved. The host has to keep the planner and the reviewer from approving.
- `stop` holds back every step that is not being signed yet. One that is goes out and is followed to its end, also after `stop` has returned true. A run that was stopped never ends as a success.
- Nothing is undone by itself. If only a part is in place, a check fails or somebody stops the run halfway, the state is `recovery_needed`. The executor then calls `planRecovery`, a person approves that plan, and `execute` runs it.
- If the planner refuses before the first request, the change is `reviewed` again. After a conflict with another executor the state stays `executing`.
- `settle` reads what happened and sends nothing. If nobody had begun the plan, `settle` ends it for good, so that a process that comes back cannot begin it, and the change has to be planned again. That is also the way on when another plan held the resource at that moment. The review and the approval are then repeated.
- One project has one event log for all its workflows. Only within it does a cloud plan stay with one incident.
- The executor needs the permission `change.plan`, also for `settle`.

| Reason                  | State             | What to do                                                                                                  |
| ----------------------- | ----------------- | ----------------------------------------------------------------------------------------------------------- |
| `change_incomplete`     | `recovery_needed` | Plan the recovery, or repair by hand                                                                        |
| `check_failed`          | `recovery_needed` | The same                                                                                                    |
| `stopped`               | `recovery_needed` | The same                                                                                                    |
| `stopped`               | `in_doubt`        | Every step went out before the stop. `settle` makes the checks, `planRecovery` goes back                    |
| `check_not_known`       | `in_doubt`        | The same                                                                                                    |
| `state_not_known`       | `in_doubt`        | The checks passed, but the resource could not be read after them. The same                                  |
| `step_result_unknown`   | `in_doubt`        | `settle`, some minutes later. Until then the planner holds the resource                                     |
| `recovery_refused`      | `recovery_needed` | Nothing of the way back was done. Plan it again                                                             |
| `recovery_incomplete`   | `recovery_needed` | Only a part of the way back was done. Plan the rest                                                         |
| `changed_since`         | `needs_person`    | The plan had succeeded, but the resource is no longer as it left it. Read it, and report the incident again |
| `nothing_in_place`      | `needs_person`    | Nothing of the change has an effect. An unused version can remain. Report the incident again                |
| `recovery_not_possible` | `needs_person`    | Nothing is left to undo, or something else changed the resource since. Read it                              |
| `restored_not_healthy`  | `needs_person`    | The old state is back and still has a problem                                                               |

## Issues

`draft` returns the text of an issue. Text from people and models is made harmless in it: no mentions, links, HTML or Markdown. The same fingerprint twice is one incident with one draft, and an issue that is already known is kept.

`publishDraft` refuses unless the host supplies an `IssuePort`. The host has none by default and this repository has no implementation. The port needs its own permission and an approval of the exact text. An approval of a cloud change does not count for it. A request whose answer was lost is never sent again.

A repository change is a third thing. `orchestratorBranches` takes the lease of a task that somebody added to the [orchestrator](../../../../orchestrator/README.md) before, and uses the patch digest from there. Its review, promotion and merge stay with the orchestrator and GitHub.

## Log

Each step is an event in a hash chain, stored before it counts. If it cannot be stored, the step does not happen. `new Workflow(ports, events)` rebuilds the state and refuses a log with a gap, an edit or another project. The end of the log can be cut off without notice, so the store has to prevent that. It also has to refuse an event whose number is taken, so that two processes cannot write one log.

After a crash, `settle` reads what the started steps did and runs none again. An approval stays used. If all steps took effect and the check fails, `settle` runs the recovery. The approval and the risk are read again before every step, on the way back too, and `stop` works during both.

Every event, view and draft says that it is synthetic. The log holds the hypotheses and plans as written, so it is private.

## For agents

`workflowAdapters` gives two tools to the connector: `submit_change_for_review` and `execute_remediation`. There is no tool for a review, an approval or a stop. The tools `create_incident_report` and `create_remediation_plan` belong to #90 and #93, and their results are the input here.

`execute_remediation` says `failed` only if the planner knows that nothing is in place. After any other end without success or recovery it says `mutation_uncertain` with the reason, also if no step had run yet.

## Limits

- With a cloud plan, the planner, its executor and the transport are the real ones, against a fixture provider. One test also has the real approval gate, broker and log (#75). The checks after a change and the evidence are stand-ins. The orchestrator is the real one in one test.
- The results of required checks come from the reviewer. They are not yet read from CI receipts (#49).
- Who a principal is comes from the host. Nothing here proves it.
