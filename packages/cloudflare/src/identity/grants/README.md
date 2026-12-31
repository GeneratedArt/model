# Grants

Decides what one caller may see and touch, for [#67](https://github.com/GeneratedArt/model/issues/67). A new project has nothing. A token that can read a whole account does not change that.

```ts
const { grants } = createIdentity(options); // from identity/policy
grants.loadMap(envelope); // signed by the issuer
grants.loadGrant(envelope);
grants.resolve(context, ref); // AliasDirectory: provider IDs, for the transport only
grants.aliasOf(context, "worker", "shared", providerId); // null for what the caller may not see
grants.aliasOfName(context, "queue", "shared", name); // throws if the map lacks a name that could be it
grants.granted(context, "queue", "shared"); // references that the caller may see
grants.view(context); // what the tool registry (#69) needs
```

## Records

Both are strict JSON inside an Ed25519 envelope `{ payload, keyId, signature }`. The signature covers `generatedart:cloudflare/<kind>`, a newline and the canonical payload, so one kind never passes for another. [`schema.ts`](schema.ts) is authoritative.

- `resource-map/1` says which provider IDs a project's aliases stand for. It is private. A resource with an empty `path` does not exist yet and may be created. `name` is what the provider calls a zone or resource, or null if that is unknown or the same as its ID.
- An alias stands for one thing. A `path` may say more than the address of an operation has a place for, and its last entry must be the thing's own ID. A build has its Worker before it. A bucket may have folders before it, named `object_prefix…`: those are what an adapter may list, and they are not part of what the bucket is.
- `project-grant/1` belongs to one principal, project and environment. It names a role, **one** account, zones, resources, tools and operations. It lasts 90 days at most.

| Rule                 | Detail                                                                                                                                           |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Not named is refused | Listing an account needs `accountTarget`. Listed items still go through `aliasOf`, because a shared account reports the resources of others too. |
| Conflicts            | Two projects may share an account or a zone, never one resource. A map that claims a resource of another project is refused.                     |
| Roles                | `session`, `operator` and `reviewer` are different. One principal has one role in a project, and nobody grants to themselves.                    |
| Revocation           | Works at once, also for calls that already run. Only a newer revision can replace a revoked one.                                                 |
| Revision             | A digest over grant and map. Decisions, approvals and cursors carry it and end when it changes.                                                  |
| Changed file         | The signature is checked on reading, not only on loading, and a manifest counts only in its own row.                                             |

`holdings` gives the reason for an empty result: `no_grant`, `grant_revoked`, `grant_not_yet_valid`, `grant_expired`, `grant_not_trusted`, `no_resource_map`, `unknown_account`, `account_not_granted`. It is for receipts. `resolve` and `view` return only `null`, so a caller cannot tell a hidden resource from one that does not exist.

## Limits

- Whoever holds an issuer key decides everything here. Keys are given to `createIdentity`, and there is no tool to create or store them.
- Discovery of accounts and zones is not here. This package never fetches an inventory.
- A copy of an older database file brings back what was valid then. Expiry limits that.

Grant and resource-map readback recheck the signed subject against the lookup
scope. Configured signing purposes are snapshotted when the key ring is made.
Changing the caller's configuration object cannot expand authority in an
already loaded ring.
