# Deterministic repository facts

Issue [#182](https://github.com/GeneratedArt/model/issues/182). The worker selects structured
facts from approved snapshots and computes bounded integer arithmetic over exact named
operands. The host checks both the selected fact and its computed value before issuing
citations. Query types include symbol, binding, route, column, workflow, constant, and
arithmetic. Use exact path and language to disambiguate identical names.

A WGSL binding query can return its group and slot. The same name in multiple files
abstains until a language or path narrows it. A route guard query reports local declared
middleware and does not infer a production route. Unknown values and contradictory
declarations produce abstentions. The worker treats source and query data as inert.

Run `pnpm test apps/ask`. Use the legacy Ask retrieval path to roll back the structured
worker while retaining the current graph and source grants. The independent Q&A
qualification cohort and approved model synthesis remain pending.
