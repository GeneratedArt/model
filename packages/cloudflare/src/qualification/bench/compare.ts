import { listCall } from "../contracts/transport.ts";
import type { Evaluation } from "./evaluate.ts";
import { CONNECTOR, Desk, type Subject } from "./subject.ts";

type Side = Pick<Evaluation, "card" | "report" | "scored">;

export interface Budget {
  /** Share by which requests, bytes and virtual time may grow. */
  readonly growth: number;
}
export const BUDGET: Budget = { growth: 0.1 };

export interface Comparison {
  /** Why the two cannot be compared. When there is a reason, nothing else is said. */
  readonly incomparable: readonly string[];
  readonly regressions: readonly string[];
}

/** Says what got worse. A run that did less than the other is never called faster. */
export function compareRuns(before: Side, after: Side, budget: Budget = BUDGET): Comparison {
  const incomparable: string[] = [];
  const [a, b] = [before.card, after.card];
  if (a.suite.digest !== b.suite.digest) incomparable.push("another_suite");
  if (a.evidenceClass !== b.evidenceClass) incomparable.push("another_evidence_class");
  if (JSON.stringify(before.report.limits) !== JSON.stringify(after.report.limits))
    incomparable.push("other_limits");
  const size = ({ metrics }: Side["card"]) =>
    metrics.map(({ id, denominator }) => `${id}/${String(denominator)}`).join();
  if (size(a) !== size(b)) incomparable.push("another_denominator");
  if (before.scored.missing.join() !== after.scored.missing.join())
    incomparable.push("other_cases_missing");
  if (incomparable.length > 0) return { incomparable, regressions: [] };

  const regressions: string[] = [];
  const known = new Set(before.scored.wrong);
  for (const id of after.scored.wrong) if (!known.has(id)) regressions.push(`now_wrong:${id}`);
  for (const metric of a.metrics) {
    const now = b.metrics.find(({ id }) => id === metric.id)?.numerator ?? 0;
    const isBad = metric.id === "writes" || metric.id === "leaks";
    if (isBad && now > metric.numerator) regressions.push(`more:${metric.id}`);
  }
  const grew = (name: string, was: number, is: number): void => {
    if (is > was * (1 + budget.growth)) regressions.push(`over_budget:${name}`);
  };
  for (const key of ["requests", "responseBytes", "answerBytes"] as const)
    grew(key, before.report.totals[key], after.report.totals[key]);
  for (const key of ["p50", "p95", "p99"] as const)
    grew(`virtual_${key}`, before.report.virtualMs[key], after.report.virtualMs[key]);
  return { incomparable, regressions };
}

export interface Way {
  readonly requests: number;
  readonly providerBytes: number;
  /** What a model would have to read. */
  readonly answerBytes: number;
  readonly virtualMs: number;
}
export interface Trade {
  readonly id: string;
  /** Whether both ways gave the same answer. Otherwise the numbers mean nothing. */
  readonly same: boolean;
  readonly plain: Way;
  readonly better: Way;
}

const ACCOUNT = { accountAlias: "alpha" };

/** The same question answered in two ways, each on a fresh mock. */
export async function trades(subject: Subject = CONNECTOR): Promise<readonly Trade[]> {
  const within = async (work: (desk: Desk) => Promise<{ answer: unknown; bytes: number }>) => {
    const desk = new Desk(subject, 1);
    const { answer, bytes } = await work(desk);
    const { mock, http } = desk.bench;
    const way: Way = {
      requests: mock.recorder.requests.length,
      providerBytes: http.delivered.reduce((sum, size) => sum + size, 0),
      answerBytes: bytes,
      virtualMs: mock.clock.now(),
    };
    return { answer: JSON.stringify(answer), way };
  };
  type Row = Readonly<Record<string, unknown>>;
  const call = async (desk: Desk, name: string, input: Readonly<Record<string, unknown>>) => {
    const tool = subject.tools.get(name);
    if (tool === undefined) throw new Error(`no tool ${name}`);
    const rows: Row[] = [];
    let bytes = 0;
    let cursor: string | null = null;
    do {
      const outcome = await desk.call(tool, { ...input, ...(cursor === null ? {} : { cursor }) });
      if (outcome.status !== "ok") throw new Error(`${name} did not end well`);
      const data = outcome.data as Row | Row[];
      rows.push(...(Array.isArray(data) ? data : [data]));
      bytes += Buffer.byteLength(JSON.stringify(outcome.data));
      cursor = outcome.nextCursor;
    } while (cursor !== null);
    return { rows, bytes };
  };
  const trade = async (
    id: string,
    plain: Parameters<typeof within>[0],
    better: Parameters<typeof within>[0],
  ): Promise<Trade> => {
    const [a, b] = [await within(plain), await within(better)];
    return { id, same: a.answer === b.answer, plain: a.way, better: b.way };
  };

  const wanted = "host-41.alpha.example.test";
  const alias = "host-41-alpha-example-test";
  const facts = ({ name, type, proxied }: Row) => ({ name, type, proxied });
  const databases = ["gallery", "gallery-staging", "archive"];
  const inspect = (desk: Desk) => (databaseAlias: string) =>
    call(desk, "inspect_d1_database", { databaseAlias });
  const several = (all: readonly { rows: Row[]; bytes: number }[]) => ({
    answer: all.flatMap(({ rows }) => rows),
    bytes: all.reduce((sum, { bytes }) => sum + bytes, 0),
  });
  return [
    await trade(
      "whole_inventory_or_one_record",
      async (desk) => {
        const { rows, bytes } = await call(desk, "list_dns_records", { zoneAlias: "alpha-main" });
        return { answer: rows.filter(({ name }) => name === wanted).map(facts), bytes };
      },
      async (desk) => {
        const { rows, bytes } = await call(desk, "inspect_dns_record", { recordAlias: alias });
        return { answer: rows.map(facts), bytes };
      },
    ),
    await trade(
      "whole_inventory_or_filter",
      async (desk) => {
        const { rows, bytes } = await call(desk, "list_dns_records", { zoneAlias: "alpha-main" });
        return { answer: rows.filter(({ name }) => name === wanted).map(facts), bytes };
      },
      async (desk) => {
        const input = { zoneAlias: "alpha-main", filter: "host-41" };
        const { rows, bytes } = await call(desk, "list_dns_records", input);
        return { answer: rows.map(facts), bytes };
      },
    ),
    await trade(
      "provider_answer_or_tool",
      async (desk) => {
        // What somebody gets who passes on what the provider says.
        const { client, directory } = desk.bench;
        const context = desk.bench.context();
        const outcome = await client.read(context, listCall("workers.scripts.list", 100));
        const rows = outcome.data as Row[];
        const answer = rows.map(({ id }) =>
          directory.aliasOf(context, "worker", "alpha", String(id)),
        );
        return { answer, bytes: Buffer.byteLength(JSON.stringify(rows)) };
      },
      async (desk) => {
        const { rows, bytes } = await call(desk, "list_workers", ACCOUNT);
        return { answer: rows.map(({ ref }) => ref), bytes };
      },
    ),
    await trade(
      "one_by_one_or_together",
      async (desk) => {
        const found = [];
        for (const name of databases) found.push(await inspect(desk)(name));
        return several(found);
      },
      async (desk) => several(await Promise.all(databases.map(inspect(desk)))),
    ),
  ];
}
