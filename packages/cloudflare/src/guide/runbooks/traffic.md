<!-- checked 2026-12-24 -->

# Traffic

## The budget is used up

Cloudflare allows 1,200 requests in five minutes for a user, over the dashboard and all user tokens together, or for an account token. GraphQL and some products have lower limits of their own. After that every call answers 429 until the time is over ([limits](https://developers.cloudflare.com/fundamentals/api/reference/limits/)).

The connector waits when the provider names a time that fits into the deadline, and tries a read again. It never repeats a change. If the time does not fit, the answer is `rate_limited` with `retry: later`.

1. Wait for the time that the provider names. If it names none, wait five minutes.
2. Do not start a second connector with the same token. It uses the same budget.
3. Look at `provenance.requests` of the last calls. Typical causes: whole lists with small pages, a loop, or somebody's script on the same user.
4. Ask for less: one resource in place of a list, a filter, a page of 100.
5. If it happens again with ordinary use, record the count and the time and escalate. A higher limit is for the owner to ask for.

A list that broke off is `partial`. What is missing is unknown.

## The answer has another shape

`malformed_response` means that an answer did not fit the reviewed schema. The connector passes nothing of it on.

1. Repeat a read once by hand. If the answer was only cut off, it goes away. Never repeat a change for this.
2. Look whether one operation is affected or all of them. All: the provider has a fault. Check its status page, and wait.
3. One operation: switch it off for the project by taking it out of the grant.
4. Compare the provider's present schema with the pinned revision in the [tool reference](../reference/tools.md). Record both revisions.
5. The owner of the operation changes the manifest, with a fixture that has the new shape. Somebody else reviews it.

Do not loosen a check in a hurry, and do not paste the raw answer into an issue: it can hold IDs and customer data. Name the operation, the time and the field.

## The provider does not answer

`provider_unavailable`, `network_failure` and `deadline_exceeded` say nothing about the resource. For a read, try later. For a change go to [Nobody knows](changes.md#nobody-knows-whether-it-worked).
