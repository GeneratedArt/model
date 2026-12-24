# Accounts and zones

For [#77](https://github.com/GeneratedArt/model/issues/77). Shared rules, errors and limits are in the [graph README](../graph/README.md).

| Tool            | Input                                       | Operations     |
| --------------- | ------------------------------------------- | -------------- |
| `list_accounts` | `limit`, `cursor`                           | `accounts.get` |
| `get_account`   | `accountAlias`                              | `accounts.get` |
| `list_zones`    | `accountAlias`, `filter`, `limit`, `cursor` | `zones.list`   |
| `get_zone`      | `zoneAlias`                                 | `zones.get`    |

- `list_accounts` reads each granted account by its ID and never lists the token's accounts. `accounts.list` is off in the manifest because the provider names no permission for it.
- **`accounts.get` is not in the manifest yet**, so both account tools answer `operation_disabled` outside the tests. It needs `Account Settings Read`.
- `list_zones` finds zones by ID, so a renamed zone keeps its alias. A zone that moved to another account is refused.
- The manifest offers no account parameter for `zones.list`, so a token that sees several accounts causes more pages to be read. Zones that are not granted are still neither shown nor counted.
- Owners, name servers, account names and verification keys are never returned.

```bash
node --test "packages/cloudflare/test/inventory/accounts/*.test.ts"
```
