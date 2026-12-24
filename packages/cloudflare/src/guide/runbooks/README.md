<!-- checked 2026-12-24 -->

# Runbooks

Owned by [#96](https://github.com/GeneratedArt/model/issues/96). What to do when the Cloudflare connector refuses, stops or cannot tell.

**The connector works offline only.** Nobody has followed these pages on a real account. They describe what the code does against the synthetic provider and what Cloudflare documents.

| Something happened                                       | Read                                                      |
| -------------------------------------------------------- | --------------------------------------------------------- |
| **Something is wrong right now and a change is running** | [Emergency stop](changes.md#emergency-stop)               |
| A credential was seen where it does not belong           | [A credential was seen](access.md#a-credential-was-seen)  |
| Nobody knows whether a change worked                     | [Nobody knows](changes.md#nobody-knows-whether-it-worked) |
| A change stopped after some of its steps                 | [Halfway](changes.md#a-change-stopped-halfway)            |
| A tool answers `denied`                                  | [Denied](access.md#a-call-is-denied)                      |
| `rate_limited`, `malformed_response`                     | [Traffic](traffic.md)                                     |
| An incident packet needs a decision                      | [Incidents](incidents.md)                                 |
| A project or token is new                                | [Access](access.md)                                       |
| Something has to be certified, approved or checked off   | [Forms](forms.md)                                         |
| Which risks and missing permissions are known            | [Risks](risks.md)                                         |

## Rules for every page

1. Unknown is an answer. Do not turn it into yes, no or zero.
2. Never send a change again because its answer is missing. Read first.
3. A denial is no fault to work around. Do not ask for wider access to get past it.
4. Nobody approves their own request.
5. No token, account ID, customer data or raw log goes into an issue, a prompt or a commit.

## Practise

You need Git, Node.js 22 and pnpm 10. No credential, account or network is used.

```bash
pnpm install --frozen-lockfile
```

Play all incidents. This shows a withdrawn grant and a stopped change, each with the requests and changes that got through, the operations with their permissions, and the digest of the manifest:

```bash
node packages/cloudflare/src/guide/runbooks/exercise.ts
```

Or take one, decide, and then look:

```bash
node packages/cloudflare/src/guide/runbooks/exercise.ts emergency-stop
```

```bash
node packages/cloudflare/src/guide/runbooks/exercise.ts emergency-stop a
```

The incidents are `expired-credential`, `revoked-scope`, `partial-state`, `rollback-unavailable`, `leaked-log`, `stale-instructions`, `rate-limited`, `answer-lost`, `incomplete-evidence`, `emergency-stop`, `schema-changed`, `somebody-else` and `not-granted`. Passing them shows that the connector and these pages agree. It does not show that a person is ready.

## Keeping these pages true

Each page has the date on which somebody last compared it with the code. The test fails for a tool, operation or error code that does not exist and for a link that leads nowhere. A page older than 90 days counts as stale. `checkInstructions` reports that, but the test does not fail for it, because a repository must not break by waiting. Whoever is on duty runs:

```bash
node packages/cloudflare/src/guide/runbooks/check.ts
```

Change the date only after reading the page against the code.
