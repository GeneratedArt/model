# Trust boundaries and capabilities

Issue [#4](https://github.com/GeneratedArt/model/issues/4). Everything is denied unless `policy.json` grants it.

```bash
pnpm test security/policy
node security/policy/src/cli.ts matrix
```

| File                | Purpose                                                                                  |
| ------------------- | ---------------------------------------------------------------------------------------- |
| `policy.json`       | Machine-readable permissions, 20 role profiles and data flows                            |
| `threats.json`      | Threat register: owner, prevention, detection, test, revocation, recovery, residual risk |
| `src/engine.ts`     | `evaluate(policy, request, trustedContext)` returns one decision and one reason code     |
| `src/approvals.ts`  | Verifies human approvals. Holds public keys only; nothing here can sign                  |
| `src/receipts.ts`   | Hash-chained audit receipts with no caller-controlled text                               |
| `src/adapters.ts`   | Answers the questions of the orchestrator (#16) and the model gateway (#11)              |
| `src/killswitch.ts` | File-backed stop. Missing or damaged state counts as halted                              |

## How a decision is made

An agent sends a `CapabilityRequest`. It is never believed. Identity, project, lease, consent, digests, isolation level and
where the instruction came from are all supplied by the host in a `TrustedContext`. A caller that fills the context from a
request, a document or a model reply defeats the boundary.

Checks run in this order: halt, request shape, forbidden operation, forbidden resource, tool registration, profile,
instruction origin, project, classification, grant, budget, path, then the rule's own requirements, then human approval.

This engine decides. It does not enforce. The component that performs the action must call it and must refuse on `deny`.

## Connecting the orchestrator and the gateway

```ts
const authorize = authorizeActions({ loaded, log, nonces, facts: (query) => hostFactsFor(query) });
const policy = authorizeModels({
  loaded,
  log,
  purpose: task.purpose,
  context: () => hostContextFor(task),
});
```

The host supplies the facts. A question is refused when its principal, role, project or policy version differs from them.

- A review or promotion also needs `evidenceResolved: true`. The host has to look up what the decision links to.
- The orchestrator asks about one promotion several times. A signed approval is therefore bound to its first decision
  record, and is refused for any other.
- A lease is refused if its scope is not open. A protected file needs an approval of its exact content, which does
  not exist yet at that point, so such a change cannot go through the orchestrator yet.
- A lease is asked about again at each renewal, so a halt also ends running work.
- Opening a gate and adopting commits each need a signed approval. The orchestrator closes a gate without asking.
- Hosted inference is refused for everyone. A tool may be proposed only by a principal that may use it.

## Permission matrix

<!-- prettier-ignore-start -->
Policy `2026-12-24.3`, digest `sha256:a1a5ebd8d37fee9fddd1924f0c809955670ce255138d4979db8e2376626ea08e`. A dash means denied.

| Tool | research-reader | repository-reader | engineering-writer | execution-worker | artwork-worker | gpu-worker | ci-collector | independent-reviewer | human-approver |
|---|---|---|---|---|---|---|---|---|---|
| `drive.read` | if consent | — | — | — | — | — | — | — | — |
| `drive.ingest` | if consent | — | — | — | — | — | — | — | — |
| `repo.read` | — | yes | yes | — | — | — | — | yes | yes |
| `repo.search` | — | yes | yes | — | — | — | — | yes | — |
| `repo.write` | — | — | if lease | — | — | — | — | — | — |
| `memory.read` | yes | yes | yes | — | — | — | — | — | yes |
| `memory.write` | — | — | — | — | — | — | — | — | if consent |
| `memory.revoke` | — | — | — | — | — | — | — | — | yes |
| `evidence.read` | yes | yes | yes | — | — | — | — | yes | yes |
| `ci.collect` | — | — | — | — | — | — | if provenance | — | — |
| `dependency.ingest` | — | — | — | if provenance | — | — | — | — | — |
| `runner.execute` | — | — | — | if isolation:container | — | — | — | — | — |
| `browser.render` | — | — | — | — | if isolation:vm + admission | — | — | — | — |
| `gpu.render` | — | — | — | — | — | if isolation:vm + gpu-isolation + admission | — | — | — |
| `review.submit` | — | — | — | — | — | — | — | if not-author | — |
| `approval.record` | — | — | — | — | — | — | — | — | if approval |
| `patch.promote` | — | — | — | — | — | — | — | — | if reviewed + approval |
| `receipt.append` | yes | yes | yes | yes | yes | yes | yes | yes | yes |
| `runtime.halt` | yes | yes | yes | yes | yes | yes | yes | yes | yes |
| `task.lease` | yes | yes | yes | yes | yes | yes | yes | yes | — |
| `model.invoke` | yes | yes | yes | — | — | — | — | yes | — |
| `tool.propose` | yes | yes | yes | — | — | — | — | yes | — |
| `gate.decide` | — | — | — | — | — | — | — | — | if approval |
| `branch.adopt` | — | — | — | — | — | — | — | — | if approval |
| sign, spend, deploy, train, merge, publish-evidence, read-credential, external-inference, change-policy-at-runtime | never | never | never | never | never | never | never | never | never |
<!-- prettier-ignore-end -->

`programme-owner` maps to the only principal that can promote, and only with a signed approval and a review of the same digest by someone else.

A lease alone is enough to write to these paths: `adapters/*/src`, `adapters/*/test`, `bench/*/src`, `bench/*/test`, `packages/*/src`, `packages/*/test`. Everything else needs human
approval as well, including `security`, `packages/artwork-sandbox`, `packages/ci-receipts`, `packages/contracts`, `packages/evidence-store`, `packages/gateway`, `packages/orchestrator`, `packages/runner` and these names in any directory:
`.claude`, `.github`, `.npmrc`, `.pnpmfile.cjs`, `AGENTS.md`, `CLAUDE.md`, `CODEOWNERS`, `package.json`. The approver signs `pathSubject(path, digest)`, so an approval for one file does not
fit another. In the open paths a lease covers `.ts` and `.json` files and `README.md` only. Dotfiles, `*.config.*`, `tsconfig*`,
declaration files and `node_modules` need approval there too, because tools take their configuration from them.

The forbidden operations and resources, the known tools and the minimum conditions of each tool are also fixed in
`src/policy.ts`. A policy file that drops one of them does not load. The digest of the reviewed `policy.json` is fixed there
as well, so every edit to it needs a matching change to the code.

The issues require 20 role profiles but do not list them. The names in `policy.json` are proposals. The authority of each
one comes only from its principal, so renaming a profile does not change a permission.

## Data flows

| Crossing                               | Carries                              | Denied when                                                                                       | Threats  |
| -------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------- | -------- |
| drive-document → research-reader       | untrusted text                       | consent missing, stale or revoked                                                                 | T01, T09 |
| product-repo → repository-reader       | untrusted source                     | project outside scope, or a tool request originates in repository content                         | T01, T02 |
| repository-reader → engineering-writer | claims                               | the claim is used as authority; only a host-issued lease grants write                             | T01, T05 |
| engineering-writer → model-repo        | patch bytes                          | no live lease, path outside scope, or a path that is not open without human approval              | T05, T12 |
| dependency → execution-worker          | toolchain and packages               | digest absent, unpinned or mismatched                                                             | T03      |
| model-weights → execution-worker       | weights                              | digest unpinned or format can carry code                                                          | T04      |
| execution-worker → evidence-store      | artifacts                            | job incomplete, artifact undeclared or over limit                                                 | T08, T11 |
| ci-artifact → ci-collector             | test output                          | attribution or trusted digest missing                                                             | T10      |
| artwork-job → artwork-worker           | artist code                          | no VM boundary or no admission receipt                                                            | T07, T08 |
| gpu-job → gpu-worker                   | shaders                              | GPU isolation not proven                                                                          | T07      |
| patch → independent-reviewer           | diff                                 | reviewer authored the subject                                                                     | T06      |
| independent-reviewer → human-approver  | review result                        | no review, a rejection, a review of a different digest, or a review by the author or the approver | T06      |
| human-approver → model-repo            | signed approval                      | signature, subject, policy digest, window or nonce fails                                          | T06, T13 |
| any → secret                           | credentials, wallet and signing keys | always                                                                                            | T05, T14 |

## Recovery procedures

These are written procedures. Only the kill switch, revocation and chain verification steps are exercised by tests.
Nobody has rehearsed them end to end, and no person has been named as recovery owner.

### R1 Halt and clean restore

1. Any principal calls `KillSwitch.halt()`. Every tool except `runtime.halt` now returns `HALTED`.
   If `halt()` throws, other processes may not see the halt: stop them by hand.
2. Verify the receipt log with `verifyChain` against the external anchor. Treat a mismatch as T13.
3. Discard worktrees, runner state and leases. Advance every lease epoch.
4. Check out the last reviewed revision into a new directory and run every test suite.
5. A human signs the `releaseSubject()` digest on their own device. An approval for an earlier halt is refused.
   If the halt record is damaged there is nothing to sign: call `halt()` again first.

### R2 Quarantine a source and purge what was derived from it

1. Mark the source's consent record revoked. The next request returns `CONSENT_STALE`.
2. Search receipts by the source's `resourceTag` to list what read it.
3. Purge derived memory and retrieval entries (#13), keeping only the audit marker (#7).
4. Repeat the retrieval and confirm that it is denied.

### R3 Discard a job, dependency or evidence set

1. Remove the pin, admission receipt or run attempt from its allowlist.
2. Delete the job state and quarantine observations that name the digest.
3. Run a clean second job and confirm that it sees nothing from the first.

### R4 Suspected credential exposure

1. Halt. Do not copy the value into an issue, receipt or chat.
2. The human owner rotates the credential at its issuer. This system has no access to it.
3. Record only the credential's name, the time and the receipt digests that bound the exposure window.
4. Add a synthetic marker of the same shape to the redaction tests before restarting.

### R5 Compromised or disputed approval

1. Add the approval id to the revoked set. For a lost device, remove the public key.
2. List receipts that name the approval's subject and reverse those changes through a new reviewed patch.
3. Enrol a replacement key through a protected-path change approved by a different human key.

## Open gaps

- No human approver key is enrolled, and key custody is undecided. Promotion is therefore impossible outside tests.
- The kill switch protects against races and damage, not against a process that can write its files. Keep them where agents cannot write.
- `MemoryNonceStore` and `MemoryBoundNonces` forget used nonces on restart. A durable store is needed before real approvals are accepted.
- The external anchor for the receipt log is not provisioned.
- The host that supplies the facts for `authorizeActions` and `authorizeModels` is not written. Until then nothing enforces these decisions.
- The product's own GitHub App, pinning and relayer credentials are outside this boundary.

The supervised engineering consumers use a lease signal and a host-owned
policy decision. Runner and artwork probe receipts are audit data. The
boundary packages verify their own local capability before launching.
Patch review accepts observations only from an independently controlled
evaluator and stage changes require recorded owner authorization.

## Exact-material execution approval

The operator selects a project, job, input snapshot, policy revision and toolchain
closure, then records them as an expiring `generatedart.execution-approval/v1`.
The host provides the current record to the runner at each crossing. The policy
validator returns an approval digest only when that record matches the expected
material. A substituted input yields `EXECUTION_APPROVAL_SCOPE`. A withdrawal
is represented by the host returning no current record. The original authority,
including the execution policy and kill switch, still applies.

The operator owns revocation. The runner owner is responsible for terminating the
workload and withholding artifacts. The reviewer checks the final receipt against
independent reference output. To recover, withhold the current approval, abort
the task lease and run cleanup. Review fresh bindings before restarting. Run
`pnpm test security/policy packages/runner` for the denial and recovery regressions.
