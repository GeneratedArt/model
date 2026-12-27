<!-- checked 2026-12-24 -->

# Forms

Fill them in within private storage. A form is no permission: the connector asks the host for the signed decision and does not read these texts. Everything in `<…>` is yours to fill in. An empty field means that the form is not complete.

## Request a certification

For [certification](../../qualification/certification/README.md). Run the plan first. It sends nothing.

```text
Mode:                     real_read | dev_write
Scope, by name:           <scopeRef>            Plan digest: <sha256:…>
Commit of the connector:  <40 characters>       Reviewed by: <person, not the builder>
Accounts and zones:       <aliases>             Environment: <must be disposable for dev_write>
Operations:               <IDs from the plan, nothing else>
Token:                    <alias, permissions, end date. Never the token>
Window:                   <from, until, UTC, at most a day>
Requests, at most:        <number>              Cost, at most: <amount, currency>
Independent source:       <who takes it, how, digest fixed before the first request>
Report goes to:           <name of the private place>
Stops when:               <the rules in the plan>, and <your own>
On duty, able to stop:    <person>
For dev_write also:
  Trials:                 <20 or more>
  Operations of each step: <create, deploy, rollback, cleanup>
  Lent, never deleted:    <existing resources that a trial may change>
  Restore was proven:     <what, when, by whom, digest>
  Left behind if stopped: <what, and who removes it>
Not known yet:            <list>
```

## Record a production approval

One for each change. It cannot be reused or widened. The connector cannot change production today, so this form has never been used.

```text
Change:                   <one sentence>
Plan digest:              <sha256:…>            Risk: HIGH | DESTRUCTIVE
Requested by:             <person>              Approved by: <owner, somebody else>
Steps and targets:        <from the plan, in order>
Seen before approving:    [ ] the difference  [ ] the baseline and its time  [ ] the review of this commit
                          [ ] the same plan carried out in development, with its receipt
Way back:                 <recovery, or "none">  What it does not bring back: <list>
If it cannot be undone:   <why it is approved all the same>
Good until:               <UTC, at most an hour>
Watch afterwards:         <what, how long, who>  Stop if: <what you would see>
```

## Check a recovery

```text
[ ] The plan is stopped, and nothing else runs on the resource
[ ] Each step is verified, not started, or in doubt. Those in doubt were read, not repeated
[ ] The cause is known, or written down as unknown
[ ] The recovery plan was approved by somebody else, with its limits read
[ ] The resource was compared with the baseline after the recovery
[ ] Stored data was looked at separately: <D1, KV, R2, queues, Durable Objects>
[ ] What is lost is written down, and the owner knows
[ ] Withdrawn rights are still withdrawn, or the owner gave them back
[ ] Nothing was left behind: <resources made by the change>
[ ] Receipts are complete, and the log verifies
[ ] Somebody who took no part has looked at this list
```
