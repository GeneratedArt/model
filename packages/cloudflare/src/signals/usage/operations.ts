import { signalOperation, type SignalOperation } from "../contracts/index.ts";

/**
 * Usage and rated cost, both through `POST /billable/usage`, which only reads. The body needs
 * POST. Left out on purpose: `GET /billing/usage` is deprecated, `GET /billable-usage` is not
 * open to every plan, and nothing that changes a budget, a payment or a subscription belongs
 * here.
 */
const read = (id: string, note: string): SignalOperation =>
  signalOperation(
    {
      id,
      transport: "rest",
      method: "POST",
      path: "/accounts/{account_id}/billable/usage",
      scope: "account",
      targetKind: "account",
      permissionCandidates: ["Billing Read"],
      entitlement: "depends on the data source of the account",
    },
    "documented",
    note,
  );

export const USAGE_OPERATIONS: readonly SignalOperation[] = [
  read("signals.usage.by_day", "quantities per metric and day"),
  read("signals.usage.by_zone", "quantities per metric, day and zone"),
  read("signals.cost.by_day", "rated cost per metric and day; it cannot be grouped by zone"),
];
