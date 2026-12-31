# Credential broker

Signs requests with tokens that nobody else sees, for [#72](https://github.com/GeneratedArt/model/issues/72).

```ts
const { broker } = createIdentity(options);
broker.register({ credentialAlias, projectKey, environment, accountAlias, use, kind, permissions });
broker.stage("alpha-read", 1);
await broker.verify(operatorContext, "alpha-read", 1, signal);
broker.activate("alpha-read", 1);
const lease = await broker.acquire(context, descriptor); // no secret in it
const headers = await lease.sign(request, call); // for this request only. Null for a read
```

There is no method that returns a token. The `Vault` port reads it for one signature, and there is no implementation of that port for a real vault.

## Signing is the last gate

`lease.sign` trusts no one, not even the transport. From the request itself it checks:

1. the method and the exact address of the reviewed operation, without tricks such as `%2F`, `..`, another host or a second query;
2. that every ID in the path belongs to one resource the caller holds;
3. that policy allows it now, see [policy](../policy/README.md);
4. for a change, that the approved call gives exactly these bytes (`requireSignable`), that its digest is the next step of an approval that was used, and that its intent is stored;
5. for a read, that its query, body and content type are those of the reviewed operation;
6. for GraphQL, that the query is the reviewed text word for word, and that the account, zone and resource in its variables belong to the caller.

What the caller says about its approval is never used. It checks all of this again after the vault answered. So code that ignores every other answer still gets no signature for anything else.

**The header it returns holds the token.** Whoever receives it could send another request with it. That is the transport (#76), which is trusted and gives it to nobody. Nothing else may get a lease.

## Tokens

- One token per project, environment, account and use. `read`, `dev-write` and `high-impact` are different tokens. A plan of risk `HIGH` or `DESTRUCTIVE` is signed with the `high-impact` token, also where the operation alone would take `dev-write`. In development that is known only once the intent is stored, so such a change needs both tokens to be active. None or two matching ones means refusal, without looking for another.
- A token counts only after `verify`, for 15 minutes. Verifying needs the `operator` role. `GET /accounts/{account_id}/tokens/verify` is for account tokens and `GET /user/tokens/verify` for user tokens. Not active, not yet valid, expired, no answer, an unreadable answer and too many bytes are different results, and none of them passes. An answer that arrives after a newer check began cannot pass either.
- Rotation: put the new token in the vault, `stage`, `verify`, `activate`. The old generation ends and its running calls stop. `revoke` ends the credential for good.
- A token that changes in the vault without `stage` is refused (`credential_changed`). Only a digest keyed with a random value in the private store is kept to notice it.

`auditPermissions` compares the approved permissions with the ones that an operator reads elsewhere. Without that reading the coverage says so. **A verified token says nothing about its permissions**: neither verify endpoint lists them.

`lease.scrub` replaces provider IDs and secret-looking text in an answer, and throws if the token itself is in there. It also finds the token in base64, hex or percent encoding, inside an encoded header, with spaces in it, or split over items that follow each other. It does not find other encodings, or parts in another order.

## Limits

- A telemetry query is over a whole account. The broker signs it only with the filters that keep it to one Worker the caller holds, and with the caller's own filters inside them. That the provider applies the outer filters to every view is an assumption. So is that a `queryId`, which a caller may send, does not replace the filters. The operation is turned off in the manifest, and both have to be settled before it is turned on.
- Only REST and reads over GraphQL. S3 is refused with `transport_not_supported`, because it needs another kind of signature. So the folders of a bucket are not enforced here yet.
- An operation of data class `secret` is refused with `secret_not_signed_here`. Its channel asks `policy.signing` itself right before the value leaves, see [high-impact](../../change/high-impact/README.md).
- Only a fixture provider. A live `HttpPort` is refused with `live_not_enabled`.
- Stopping running calls works inside one process. Another process notices at its next signature.
- The agent cannot create, roll or delete a token.
- A token is a JavaScript string for a moment. It cannot be wiped from memory.

References: [verify an account token](https://developers.cloudflare.com/api/resources/accounts/subresources/tokens/methods/verify/), [verify a user token](https://developers.cloudflare.com/api/resources/user/subresources/tokens/methods/verify/), [permissions](https://developers.cloudflare.com/fundamentals/api/reference/permissions/).

A lease captures the grant and resource-map revision as well as the verified
credential generation. A fresh grant needs a new lease even when it still
permits the operation. The broker rechecks after vault reads and before
redaction or signing. Revoked credentials cannot produce a current
permission-audit match. S3 metadata tests use the synthetic signer only.
