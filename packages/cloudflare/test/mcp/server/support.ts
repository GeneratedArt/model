import { FixtureAudit, VirtualClock } from "../../../src/core/fixtures/index.ts";
import {
  type Adapter,
  CATALOGUE,
  type GrantView,
  Registry,
} from "../../../src/mcp/registry/index.ts";
import {
  Connector,
  type ConnectorLimits,
  type ConnectorPorts,
  DEFAULT_LIMITS,
  type LogEvent,
} from "../../../src/mcp/server/index.ts";
import { account, allows, answer, everything, manifest } from "../registry/support.ts";

export const MAIN = { accountAlias: "main" };
export const PLAN = { planRef: "plan_12345678", approvalRef: "apr_12345678" };

const registry = new Registry(CATALOGUE, manifest());

/** A connector whose adapters the test supplies. Without one, `get_account` answers. */
export function setUp(
  adapters: Record<string, Adapter> = { get_account: async () => answer(account) },
  edits: Partial<ConnectorPorts> = {},
  limits: Partial<ConnectorLimits> = {},
) {
  const clock = new VirtualClock();
  const audit = new FixtureAudit();
  const logged: LogEvent[] = [];
  const state = { grant: everything as GrantView | null };
  const connector = new Connector(
    {
      registry,
      clock,
      evidenceClass: "synthetic",
      grant: () => state.grant,
      authorize: allows,
      adapterFor: (id) => adapters[id],
      audit,
      log: (event) => void logged.push(event),
      ...edits,
    },
    { ...DEFAULT_LIMITS, ...limits },
  );
  return { connector, clock, audit, logged, state };
}

/** Works until it is told to stop, and then does. */
export const untilStopped: Adapter = (_, signal) =>
  new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => {
      reject(new Error("stopped"));
    });
  });
export const never = () => new Promise<never>(() => undefined);
export const tick = () => new Promise((resolve) => setImmediate(resolve));
