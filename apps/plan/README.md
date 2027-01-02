# Engineering plan preview

Issue [#48](https://github.com/GeneratedArt/model/issues/48). A typed fixture
request declares repository, pinned base, traceable source spans, tasks,
dependencies, file scopes, cost estimates and mandatory checks. The host
supplies issue inventory, exact owners, current revisions and open scopes.
The orchestrator's existing graph traversal places dependencies first. The
result is a dry-run digest. An existing stable key resolves to the current
issue and a changed input invalidates the previous handoff decision.

Run `pnpm test apps/plan`. A migration followed by a client change yields
migration first. An active lease overlapping either path blocks the draft.
Discard the draft digest to reverse it. Issue scheduling and structural
code retrieval remain with the orchestrator and repository index.

The draft binds the proposed attempt and wall-clock ceilings when supplied. Changing either
requires a new decision. Active-path conflicts use the same normalized scope check as the
orchestrator, including scopes written with a trailing slash.
