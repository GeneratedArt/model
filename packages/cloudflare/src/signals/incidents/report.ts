import { structuredDigest, type Sha256 } from "@generatedart/contracts";
import {
  compareText,
  parseIncident,
  relateChanges,
  signalDigest,
  toMs,
  type Change,
  type CorrelationRules,
  type Incident,
  type RelatedChange,
  type Signal,
} from "../contracts/index.ts";
import type { Detected } from "./detect.ts";
import { candidatesFor, Facts, weigh } from "./hypotheses.ts";

export interface TimelineEntry {
  readonly at: string;
  readonly event: string;
  /** Receipt or signal that says so. */
  readonly ref: string;
}

/** Everything in it follows from signals, receipts and rules. No model wrote any of it. */
export interface IncidentReport {
  readonly version: 1;
  readonly incident: Incident;
  readonly timeline: readonly TimelineEntry[];
  readonly related: readonly RelatedChange[];
  /** Other incidents at the same time. Being simultaneous is all that is known. */
  readonly concurrent: readonly Sha256[];
  readonly missing: readonly string[];
  readonly diagnostics: readonly string[];
  readonly proposals: readonly {
    readonly hypothesis: string;
    readonly fix: string;
    readonly verify: string;
  }[];
  readonly rollback: string;
  readonly digest: Sha256;
}

export interface ReportInput {
  readonly detected: Detected;
  readonly all: readonly Detected[];
  readonly signals: readonly Signal[];
  readonly changes: readonly Change[];
  /** What the signals do not show, as `source: reason`. */
  readonly gaps: readonly string[];
  readonly correlation: CorrelationRules;
}

export const DEFAULT_CORRELATION: CorrelationRules = {
  lookbackMs: 24 * 3_600_000,
  skewMs: 120_000,
};
const MAX_TIMELINE = 60;
/** Entries of each other list, so that one report always fits the answer of a tool. */
const MAX_LISTED = 50;

export function buildReport({
  detected: { incident, onset, evidence },
  all,
  signals,
  changes,
  gaps,
  correlation,
}: ReportInput): IncidentReport {
  const own = (item: { project: string; environment: string }) =>
    item.project === incident.project && item.environment === incident.environment;
  // Evidence of another project never gets this far. If it does, that is a fault to stop at.
  if (![...signals, ...evidence, ...changes, ...all.map((d) => d.incident)].every(own)) {
    throw new TypeError("evidence of another project");
  }
  const related = relateChanges(onset, changes, correlation);
  const facts = new Facts(incident, signals, related, gaps);
  const full = parseIncident({ ...incident, hypotheses: weigh(incident.condition, facts) });
  const chosen = new Map(candidatesFor(incident.condition).map((c) => [c.id, c]));
  const ranked = full.hypotheses.flatMap(({ id }) => chosen.get(id) ?? []);
  const entries: TimelineEntry[] = [
    ...evidence.map((signal): TimelineEntry => ({
      at: signal.windowStart,
      event: `${signal.kind} of ${signal.scopeAlias} is ${signal.value ?? "unknown"} ${signal.unit}`,
      ref: signalDigest(signal),
    })),
    ...related.map(({ change }): TimelineEntry => ({
      at: change.at,
      event: `${change.kind} ${change.alias} ${change.status} at ${change.revision?.slice(0, 12) ?? "unknown commit"}`,
      ref: change.receiptRef,
    })),
  ].sort(
    (a, b) => compareText(a.at, b.at) || compareText(a.event, b.event) || compareText(a.ref, b.ref),
  );
  const previous = related.find(
    ({ change, relation }) => change.kind === "deployment" && relation === "before",
  );
  const concurrent = all
    .filter(
      ({ incident: other }) =>
        other.fingerprint !== incident.fingerprint &&
        toMs(other.firstSeen) < toMs(incident.lastSeen) &&
        toMs(other.lastSeen) > toMs(incident.firstSeen),
    )
    .map(({ incident: other }) => other.fingerprint);
  const more = (what: string, count: number, max: number) =>
    count > max ? [`${what}: ${count - max} more`] : [];
  const body = {
    version: 1 as const,
    incident: full,
    timeline: entries.slice(0, MAX_TIMELINE),
    // All were weighed. The first ones are nearest to the onset.
    related: related.slice(0, MAX_LISTED),
    concurrent: concurrent.slice(0, MAX_LISTED),
    missing: [
      ...gaps.slice(0, MAX_LISTED),
      ...more("gaps", gaps.length, MAX_LISTED),
      ...more("timeline", entries.length, MAX_TIMELINE),
      ...more("related", related.length, MAX_LISTED),
      ...more("concurrent", concurrent.length, MAX_LISTED),
      ...(evidence.length > incident.signals.length
        ? [`signals: ${evidence.length - incident.signals.length} not named`]
        : []),
    ],
    diagnostics: [...new Set(ranked.flatMap(({ diagnose }) => diagnose))],
    proposals: ranked.map(({ id, fix, verify }) => ({ hypothesis: id, fix, verify })),
    rollback:
      previous === undefined
        ? "No deployment precedes the onset, so there is nothing known to go back to."
        : `Candidate: the version before ${previous.change.alias} at ${previous.change.revision?.slice(0, 12) ?? "unknown commit"}. It needs its own plan and approval.`,
  };
  return { ...body, digest: structuredDigest("cloudflare/incident-report/v1", body) };
}

/** A draft that somebody may post. Nothing here can post it. */
export interface IssueDraft {
  readonly title: string;
  readonly body: string;
  readonly labels: readonly string[];
  readonly posted: false;
  /** It names resources and weak points, so a person decides where it may go. */
  readonly visibility: "private";
}

const bullets = (lines: readonly string[]): string =>
  lines.length === 0 ? "- None.\n" : lines.map((line) => `- ${line}\n`).join("");

export function draftIssue(report: IncidentReport): IssueDraft {
  const { incident } = report;
  const label = incident.condition.replaceAll("_", " ");
  const hypotheses = incident.hypotheses
    .map(
      (h) =>
        `### ${h.statement}\n\nConfidence: ${h.confidence}. The cause is not established.\n\n` +
        `Supports:\n\n${bullets(h.supporting)}\nContradicts:\n\n${bullets(h.contradicting)}\n` +
        `Missing:\n\n${bullets(h.missing)}\n`,
    )
    .join("");
  const warning =
    incident.evidenceClass === "synthetic"
      ? "**Synthetic evidence. This did not happen to a real service.**\n\n"
      : "";
  const body =
    warning +
    `Status: ${incident.status}. Seen from ${incident.firstSeen} to ${incident.lastSeen} in ${incident.environment}.\n\n` +
    `Affected: ${incident.affectedAliases.join(", ")} in ${incident.scopeAlias}\n\n` +
    `Incident \`${incident.fingerprint}\`, report \`${report.digest}\`\n\n` +
    `## Timeline\n\n${bullets(report.timeline.map(({ at, event }) => `${at} ${event}`))}\n` +
    `## Hypotheses\n\n${hypotheses}` +
    `## Missing evidence\n\n${bullets(report.missing)}\n` +
    `## Next steps, read only\n\n${bullets(report.diagnostics)}\n` +
    `## Proposed fixes and how to check them\n\n${bullets(report.proposals.map((p) => `If ${p.hypothesis}: ${p.fix} Check: ${p.verify}`))}\n` +
    `## Rollback\n\n${report.rollback}\n`;
  return {
    title: `Incident: ${label} in ${incident.affectedAliases.join(", ")}`,
    body,
    labels: ["incident"],
    posted: false,
    visibility: "private",
  };
}

/** What a model said about a report. It is kept beside the report and never inside it. */
export interface ModelNote {
  readonly reportDigest: Sha256;
  readonly author: string;
  readonly text: string;
  readonly verified: false;
}

export function noteFromModel(report: IncidentReport, author: string, text: string): ModelNote {
  if (!/^[a-z0-9][a-z0-9.-]{0,62}$/.test(author)) throw new TypeError("author is not a name");
  // Plain words only: no markup, mention or link can act on whoever reads it.
  const plain = text
    .replace(/https?:\/\/\S*/g, "(link removed)")
    .replace(/[^\p{L}\p{N} .,;:?'"%()/-]+/gu, " ")
    .replace(/ {2,}/g, " ")
    .trim()
    .slice(0, 1000);
  return { reportDigest: report.digest, author, text: plain, verified: false };
}
