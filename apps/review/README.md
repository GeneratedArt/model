# Regression evidence and independent patch review

Owned by [#18](https://github.com/GeneratedArt/model/issues/18). Runs the evidence for a patch itself, writes a packet a reviewer can check, and decides a handoff only from an independent approval of that exact evidence. It does not push, merge or post.

```bash
node apps/review/src/cli.ts example
```

This verifies the [synthetic repair](fixtures/tasks/pick-index) and prints the preview. It ends as `pending_review`, because nobody has approved it.

## Checks

Nothing the writer reports is read. Every check runs on trees built from the base commit and the patch bytes.

**A hostile patch can forge the project's own suite.** Those tests load the patched code into their own process, so it can write any result it likes, with or without a container. This affects `suite`, `no-new-skips`, `base-tests-still-pass`, `regression-test`, `coverage-measured` and `suite-sensitivity`. They show honest mistakes. Every packet records `patchCanForgeResults`.

The oracle is separate. Its tests open the patched code with `openSubject` from [`subject.ts`](src/oracle-kit/subject.ts), which runs it in another process. That process may read the patched tree and nothing else, and only data comes back. An oracle that loads the code itself is refused. The restriction is Node's permission model, which is not a sandbox against every attack, so untrusted work still needs the runner of #17. With the local executor the suite and the oracle also run at the same time, as one user, with their copies in one scratch directory. Trust an oracle result about hostile code only from an isolated executor.

| Check                   | Passes when                                                                                     |
| ----------------------- | ----------------------------------------------------------------------------------------------- |
| `oracle-independent`    | The writer wrote neither the oracle nor this verification                                       |
| `patch-applies`         | The patch applies exactly and changes something                                                 |
| `no-links`              | The patch adds or changes no symbolic link or submodule. Checked before any file is written     |
| `failure-reproduced`    | Exactly the named oracle tests fail at the base, each on an assertion and not a crash           |
| `oracle`                | The same oracle tests all run and pass with the patch                                           |
| `suite`                 | The project's own suite passes                                                                  |
| `no-new-skips`          | No test became skipped or todo                                                                  |
| `test-integrity`        | No test, test file or assertion was removed or changed, and no check configuration was touched  |
| `base-tests-still-pass` | The base's own tests pass on the patched code, so a weakened expectation is exposed             |
| `regression-test`       | An added test fails when the fix is taken away                                                  |
| `coverage-measured`     | Coverage ran. Uncovered and unclassified changed lines are listed                               |
| `oracle-sensitivity`    | The oracle notices every seeded defect. This also exposes a patch that disables assertions      |
| `rollback`              | Reversing the patch was tried and gave back the exact base tree                                 |
| `suite-sensitivity`     | Advisory. The project's suite notices the seeded defects too                                    |
| `security-scan`         | Advisory. A pattern scan that points a reviewer at risky lines. It is **not** a security review |

A check that did not run is `missing`, `timeout`, `blocked` or `incomplete`, and never a pass. A run is `incomplete` when a listed test file never reported its end, or when the exit code and the results disagree. Node drops some files without a word, for example one whose name reads as a pattern. A file without tests, and one that calls `process.exit(0)`, also count as not ended, because Node reports both as a single pass.

`test-integrity`, `no-new-skips` and `regression-test` compare with the base. If the base's own suite did not finish, they take that outcome, because nothing is then known to be gone or new.

## Handoff

`disposePatch` returns `accepted`, `rejected`, `pending_review` or `blocked`. Acceptance needs all of these:

- every required check passed, on the patch bytes and base commit being handed off now
- a contract `Decision` from a person who did not work on the patch, write the oracle or run this verification
- that decision is about this repository and was made after the evidence, unexpired and unrevoked
- that decision names the patch digest **and** cites the receipt for this packet
- its reasons include `expected_behavior_confirmed` and `security_reviewed`, and `security_findings_accepted` when the scan found something
- no reviewer has a rejection open. Only a later valid approval by the same person takes one back

`compareReceipts` lists every check that a supplied receipt claims as better than a fresh run showed. `toItemResult` passes a reviewed patch to [#6](../../evaluation/protocol). Values nobody measured stay null.

## With the orchestrator and runner

- **#16** binds a decision to a patch digest. This package uses the same digest, over the base revision and the diff, and a test compares the two. It adds the receipt link, so an approval also names its evidence. Hand over the diff bytes exactly as submitted.
- **#17** can implement `Executor`. A `blocked` run stays blocked here. It must start Node with `--disable-sigusr1`, as `localExecutor` does. The isolation label is the executor's own word, so the caller must know which executor it passes.
- The included `localExecutor` is an ordinary process and **not a sandbox**. Use it only for synthetic tasks from this repository. Observed evidence produced without isolation is refused with `isolation_required`.

## Limits

- Only Node's test runner is supported. Foundry and browser suites need their own executor.
- Children that a test leaves behind are ended with the run, unless they started a session of their own.
- Tests run once. A flaky test can pass by chance.
- `test-integrity` reads lines, not syntax. It can flag a harmless edit, which the task owner may allow by path. `base-tests-still-pass` does not depend on that reading, except for the files allowed.
- A patch could detect the oracle and behave differently for it. Hidden oracles and human reading are the defence.
- Principals are names. The caller must establish who sent a decision.
- **L2 is not qualified.** One public example exists. There is no 50-task held-out cohort, and no candidate has been run.

Rollback: remove `src`, `test` and `fixtures`. Nothing on `main` depends on them.
