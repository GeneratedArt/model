# Transport

Sends the operations of the [manifest](../operations/README.md) through injected ports, for [#76](https://github.com/GeneratedArt/model/issues/76). It covers REST, GraphQL and S3 metadata.

```ts
import { CloudflareTransport } from "@generatedart/cloudflare/core/transport";
const client = new CloudflareTransport({
  manifest,
  http,
  directory,
  authorizer,
  broker,
  audit,
  clock,
});
const outcome = await client.read(context, { operationId: "queues.list", target, limit: 50 });
```

There is no implementation of `HttpPort` that reaches a network. Adding one is a separate, reviewed change.

## Reading

- The request comes from the manifest. A caller sets only listed parameters. IDs come from the grant, and one that could change the address is refused.
- Policy is asked before the credential, before every request, and before the answer is returned. If the grant or policy changes on the way, the answer is dropped.
- A list returns at most `limit` items, 25 by default and 100 at most, and a cursor for the rest. A build log may have 10,000, one per line, because the provider chooses the size of its pages. The cursor works only for the same caller, list, limit and grant, for 15 minutes.
- A page that came with provider errors makes the list `partial`, with a cursor if some of its items did not fit.
- A list that stops early is `partial` and says why: a failed later page, the request budget, a repeated page, or fewer items than the provider's total. Totals are ignored when a filter is set, because some of them ignore filters.
- Retries happen here and nowhere else: up to 3 requests per page, for 429, 408, 5xx and lost connections, with growing random pauses or the provider's own `Retry-After`. One 429 holds back all calls with the same credential and scope.

- A telemetry query gets the filters for its target from the grant. The caller's filters, also those joined with "or", only narrow it further.

| Limit                                     | Default |
| ----------------------------------------- | ------- |
| Requests at once per credential and scope | 4       |
| Requests per call                         | 12      |
| Time per request                          | 20 s    |
| Longest wait the provider may ask for     | 30 s    |
| Size of one answer                        | 4 MiB   |

The deadline of the `Context` ends everything, also a question to policy that gets no answer. The clock is read again right before a request is signed and right before it is sent, because a timer is late if the process was busy.

## Changing

`mutate` is for the plan executor ([#83](https://github.com/GeneratedArt/model/issues/83)) only. It refuses a live provider and every operation that carries a secret.

- The call is copied first. Changing the object later changes nothing that is sent.
- `mutate` checks the approval but does not count its uses. That is the approval gate's part, and the executor uses it once per plan.
- An intent is stored before the request. If that fails, nothing is sent.
- The request is sent once and never again.
- The caller can stop a change until it is about to be signed, and then nothing was sent. After that it goes on.
- Only a clear refusal, or a request that never left, proves that nothing changed. Everything else is `mutation_uncertain`: a timeout, the end of the deadline, a 5xx, a redirect, an unreadable answer, a result that could not be stored.

## Not verified

No request was sent to Cloudflare. The GraphQL error codes `authz` and `budget`, that telemetry applies the outer filters to every view and search, the exact meaning of each `total_count` and the behaviour of R2 with these requests come from documentation or are assumptions. The deadline uses the clock that the host injects. A call that is refused before its operation and target are known leaves no receipt, only an outcome.

## Tests

```bash
node --test "packages/cloudflare/test/core/transport/*.test.ts"
```

The transport validates response status and normalizes header names before
decoding, refusing duplicates. It records only recognized request-ID
forms. GraphQL partial errors are preserved without copying provider
messages. R2 lists validate echoed bucket and prefix metadata when present,
require every key to match the requested prefix, and validate continuation metadata.
When a cursor resumes within a page, the provider has to return the same
page before the saved offset can be applied.
