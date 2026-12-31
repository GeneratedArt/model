import {
  accountOf,
  accountRef,
  ALIAS,
  type Answer,
  DEFAULT_LIMIT,
  defineTool,
  dig,
  findGranted,
  instant,
  LIST_PROPERTIES,
  listGranted,
  type ListInput,
  listOf,
  flag,
  oneOf,
  optional,
  manifestReads,
  reference,
  requireSame,
  rows,
  type Session,
  type Shape,
  shape,
  text,
} from "../graph/index.ts";
import { ConnectorError, type ResourceRef } from "../../index.ts";

export const ACCOUNT_OPERATIONS = [...manifestReads("accounts.get", "zones.list", "zones.get")];

const accountFields = {
  type: optional(oneOf("standard", "enterprise")),
  createdAt: optional({ ...instant, path: "created_on" }),
};
const accountSummary = shape({ ref: reference, ...accountFields });
export type AccountSummary = Shape<{ ref: typeof reference } & typeof accountFields>;

export const hostname = text(/^(\*\.)?[a-z0-9_]([a-z0-9_-]{0,62}\.)*[a-z0-9_-]{1,63}$/, 253);
const zoneFields = {
  name: hostname,
  status: optional(oneOf("initializing", "pending", "active", "moved")),
  type: optional(oneOf("full", "partial", "secondary", "internal")),
  paused: optional(flag),
  /** The provider's name for the plan. It decides which products can be read at all. */
  plan: optional({ ...text(/^[a-z0-9_-]{1,40}$/, 40), path: "plan.legacy_id" }),
  createdAt: optional({ ...instant, path: "created_on" }),
};
const zoneSummary = shape({ ref: reference, ...zoneFields });
export type ZoneSummary = Shape<{ ref: typeof reference } & typeof zoneFields>;

async function readAccount(session: Session, ref: ResourceRef): Promise<AccountSummary> {
  const { data } = await session.read("accounts.get", ref);
  requireSame(session, ref, dig(data, "id"));
  return { ref, ...shape(accountFields).read(data) };
}

function readZone(session: Session, item: unknown, ref: ResourceRef): ZoneSummary {
  // A zone that moved to another account is no longer the one that was granted.
  requireSame(session, accountOf(session, ref), dig(item, "account.id"));
  return { ref, ...shape(zoneFields).read(item) };
}

/** Reads each granted account by its ID, so no other account is ever asked about. */
export const listAccounts = defineTool<Omit<ListInput, "filter">, AccountSummary[]>({
  name: "list_accounts",
  description: "Lists the Cloudflare accounts this project was granted.",
  operations: ["accounts.get"],
  properties: { limit: LIST_PROPERTIES.limit, cursor: LIST_PROPERTIES.cursor },
  output: listOf(accountSummary),
  run: async (session, { limit = DEFAULT_LIMIT, cursor }): Promise<Answer<AccountSummary[]>> => {
    const { host, context } = session;
    const granted = host.directory
      .granted(context, "account", null)
      .toSorted((a, b) => (a.alias < b.alias ? -1 : 1));
    const [first] = granted;
    if (first === undefined) throw new ConnectorError("policy_denied", "no account is granted");
    session.require(first);
    const binding = {
      context,
      operationId: "accounts.get",
      query: { list: "granted accounts", limit },
      revision: session.revision,
    };
    const now = host.clock.now();
    const from = cursor === undefined ? 0 : Number(host.cursors.open(binding, cursor, now));
    if (!Number.isSafeInteger(from) || from < 0 || from >= granted.length)
      throw new ConnectorError("cursor_invalid", "the account page no longer exists");
    const data: AccountSummary[] = [];
    for (const ref of granted.slice(from, from + limit)) {
      const found = await session.part(`account/${ref.alias}`, () => readAccount(session, ref));
      if (found !== null) data.push(found);
    }
    const end = from + limit;
    const next = end < granted.length ? host.cursors.seal(binding, String(end), now) : null;
    return { data, items: data.length, next };
  },
});

export const getAccount = defineTool<{ accountAlias: string }, AccountSummary>({
  name: "get_account",
  description: "Describes one granted Cloudflare account.",
  operations: ["accounts.get"],
  properties: { accountAlias: ALIAS },
  required: ["accountAlias"],
  output: accountSummary,
  run: async (session, { accountAlias }) => ({
    data: await readAccount(session, accountRef(session.context, accountAlias)),
    items: 1,
  }),
});

export const listZones = defineTool<ListInput & { accountAlias: string }, ZoneSummary[]>({
  name: "list_zones",
  description: "Lists the granted zones of one account. Other zones are neither shown nor counted.",
  operations: ["zones.list"],
  properties: { accountAlias: ALIAS, ...LIST_PROPERTIES },
  required: ["accountAlias"],
  output: listOf(zoneSummary),
  run: (session, { accountAlias, ...asked }) => {
    const target = accountRef(session.context, accountAlias);
    return listGranted(
      session,
      {
        operationId: "zones.list",
        target,
        kind: "zone",
        scopeAlias: accountAlias,
        rows,
        idPath: "id",
        read: (item, ref) => readZone(session, item, ref),
      },
      asked,
    );
  },
});

export const getZone = defineTool<{ zoneAlias: string }, ZoneSummary>({
  name: "get_zone",
  description: "Describes one granted zone.",
  operations: ["zones.get"],
  properties: { zoneAlias: ALIAS },
  required: ["zoneAlias"],
  output: zoneSummary,
  run: async (session, { zoneAlias }) => {
    const ref = findGranted(session, "zone", zoneAlias);
    const { data } = await session.read("zones.get", ref);
    requireSame(session, ref, dig(data, "id"));
    return { data: readZone(session, data, ref), items: 1 };
  },
});

export const ACCOUNT_TOOLS = [listAccounts, getAccount, listZones, getZone] as const;
