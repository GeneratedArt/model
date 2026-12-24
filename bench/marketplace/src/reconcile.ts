import { royaltyAmount } from "@generatedart/bench-contracts";
import {
  finalityHeights,
  IndexError,
  reportDrift,
  resolveTokenHash,
  supplyOf,
  tokenKey,
  type TokenReceipt,
  tokenReceipt,
} from "@generatedart/bench-indexer";
import { canonicalize, structuredDigest } from "@generatedart/contracts";
import { traceDigest } from "@generatedart/github-release";
import { type DivergenceCode, DIVERGENCES } from "./divergence.ts";
import {
  type EditionEvidence,
  type LoadCheck,
  parseInstant,
  parseUint,
  TermsError,
  type PhysicalRequest,
  type Use,
} from "./evidence.ts";

export const ACTIONS = ["display", "mint", "render", "physical_request"] as const;
export type Action = (typeof ACTIONS)[number];

/** `missing` means that no evidence was supplied. `diverged` means that evidence disagrees. */
export interface Finding {
  code: DivergenceCode;
  state: "missing" | "diverged";
  /** Actions that this problem blocks. Empty for something to repair that decides nothing. */
  blocks: Action[];
  explanation: string;
  recovery: string;
  /** Keys of `evidence` in the report. Never empty. */
  evidence: string[];
}

export interface EditionReport {
  schema: "generatedart.edition-report";
  version: 1;
  asOf: string;
  /** `synthetic` when any evidence is. Such a report says nothing about a real edition. */
  evidenceClass: "observed" | "synthetic";
  subject: { chainId: number; slug: string; contract: string | null; tokenId: string | null };
  /** Digest of each evidence item that was supplied, or null for one that was not. */
  evidence: Record<string, string | null>;
  /**
   * `eligible` means that this evidence contains no reason to stop. It starts nothing, and a person
   * or service with authority still has to decide.
   */
  actions: Record<Action, { status: "eligible" | "blocked"; blockers: DivergenceCode[] }>;
  findings: Finding[];
  /** People whose load check settled what the dependency scan could not read. */
  artworkCheckedBy: string[];
  ledger: { owner: string | null; tokenHash: string | null; supply: number | null };
  /** Royalties are a request by the contract. No evidence here can show that one was paid. */
  royalty: "signal_only";
  digest: string;
}

const EVERY: Action[] = [...ACTIONS];
const USES: Record<Use, Action> = {
  display: "display",
  mint: "mint",
  render: "render",
  print: "physical_request",
};
const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

class Findings {
  readonly list: Finding[] = [];

  add(
    state: Finding["state"],
    code: DivergenceCode,
    blocks: Action[],
    ...evidence: string[]
  ): void {
    const [explanation, recovery] = DIVERGENCES[code];
    this.list.push({ code, state, blocks, explanation, recovery, evidence });
  }
}

function checkRelease({ release, terms }: EditionEvidence, out: Findings): void {
  const blocks: Action[] = ["mint", "physical_request"];
  if (release === null) {
    out.add("missing", "release_absent", blocks, "release");
    return;
  }
  if (traceDigest(release) !== release.digest) {
    out.add("diverged", "release_altered", blocks, "release");
  }
  if (release.verdict !== "verified") {
    const state = release.verdict === "blocked" ? "diverged" : "missing";
    out.add(state, "release_not_verified", blocks, "release");
  }
  const matches =
    same(release.repository, terms.repository) &&
    release.tag === terms.tag &&
    (release.bundleCid === null || release.bundleCid === terms.bundleCid);
  if (!matches) out.add("diverged", "release_differs", blocks, "release", "terms");
}

const isMetadata = (code: string): boolean => code.startsWith("metadata_");

/** Returns the reviewers whose check settled what the scan could not read. */
function checkArtifact(input: EditionEvidence, out: Findings): string[] {
  const { artifact, terms, loadChecks } = input;
  const now = parseInstant(input.asOf, "asOf");
  // Someone has to have looked, and not the artist whose work it is.
  const artist = terms.artist.toLowerCase().replace(/^0x/, "");
  const isNamed = ({ reviewer }: LoadCheck): boolean => {
    const visible = reviewer.replace(/[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]/gu, "");
    const plain = reviewer.normalize("NFKD").replace(/[^\p{L}\p{N}]/gu, "");
    return visible !== "" && !plain.toLowerCase().includes(artist);
  };
  if (!loadChecks.every(isNamed)) throw new TermsError("loadCheck.reviewer");
  const checks = loadChecks.filter(
    (c) =>
      c.bundleCid === terms.bundleCid && parseInstant(c.checkedAt, "loadCheck.checkedAt") <= now,
  );
  const blocks: Action[] = ["display", "mint", "render"];
  if (artifact === null) {
    out.add("missing", "artifact_absent", blocks, "artifact");
    return [];
  }
  const wrongBundle =
    artifact.subject.bundleCid !== terms.bundleCid ||
    artifact.integrity.findings.includes("bundle_cid_differs");
  if (wrongBundle) out.add("diverged", "artifact_differs", blocks, "artifact", "terms");
  if (artifact.rights.status === "denied") {
    out.add("diverged", "rights_denied", EVERY, "artifact");
  }
  if (artifact.integrity.findings.includes("bytes_not_retrieved")) {
    const state = artifact.availability.status === "unknown" ? "missing" : "diverged";
    out.add(state, "artwork_unavailable", blocks, "artifact");
  }
  const codes = artifact.layout.findings.map((f) => f.code).filter((code) => !isMetadata(code));
  if (codes.some((code) => code !== "scan_incomplete")) {
    out.add("diverged", "artwork_broken", blocks, "artifact");
  }
  const clean = checks.filter((c) => c.outcome === "nothing_missing");
  const unread = codes.includes("scan_incomplete");
  // A layout that is not called sound, without a reason given, is not taken for a sound one.
  const { status } = artifact.layout;
  const reason =
    artifact.subject.tokens.length === 0 ||
    artifact.integrity.findings.includes("bytes_not_retrieved");
  const unexplained =
    artifact.layout.findings.length === 0 &&
    status !== "resolves" &&
    !(status === "unknown" && reason);
  if (unexplained || (unread && clean.length === 0)) {
    out.add("missing", "artwork_unread", blocks, "artifact", "loadChecks");
  }
  // Bytes do not change under a CID, so one missing file outweighs any later check.
  if (checks.some((c) => c.outcome !== "nothing_missing")) {
    out.add("diverged", "artwork_broken", blocks, "loadChecks");
  }
  const settled = unread && checks.length === clean.length;
  return settled ? [...new Set(clean.map((c) => c.reviewer))].sort() : [];
}

/** A report about token 0 says nothing about token 1, nor about token 0 with another hash. */
function checkMetadata(
  { artifact, release, contract, tokenId }: EditionEvidence,
  ledger: Ledger,
  out: Findings,
): void {
  if (artifact === null || tokenId === null) return;
  // A finding about another token's file says nothing about this one.
  const own = artifact.layout.findings.filter((f) => ["", `${tokenId}.json`].includes(f.path));
  const codes = [...own.map((f) => f.code), ...artifact.integrity.findings];
  const broken = codes.filter(isMetadata);
  if (broken.length > 0) {
    const absent = broken.every((code) => code === "metadata_absent");
    out.add(absent ? "missing" : "diverged", "metadata_broken", ["display"], "artifact");
  }
  // The release and the check have to be about one metadata bundle.
  const released = release?.metadataCid ?? null;
  if (released !== null && released !== artifact.subject.metadataCid) {
    out.add("diverged", "metadata_broken", ["display"], "release", "artifact");
  }
  // The contract's `tokenURI` points into the bundle while its metadata field is empty.
  const stored = contract?.metadataCid ?? "";
  const served = stored === "" ? contract?.bundleCid : stored;
  if (
    contract !== null &&
    (served !== artifact.subject.metadataCid || contract.rendererBase !== artifact.subject.renderer)
  ) {
    out.add("diverged", "metadata_not_on_contract", ["display"], "contract", "artifact");
  }
  const covered = artifact.subject.tokens.filter((t) => t.tokenId === tokenId);
  if (covered.length === 0) {
    out.add("missing", "metadata_not_checked", ["display"], "artifact");
  } else if (ledger.tokenHash === null) {
    out.add("missing", "metadata_unconfirmed", ["display"], "artifact", "index");
  } else if (covered.some((t) => t.tokenHash !== null && t.tokenHash !== ledger.tokenHash)) {
    out.add("diverged", "metadata_broken", ["display"], "artifact", "index");
  }
}

function checkContract(input: EditionEvidence, out: Findings): void {
  const { contract, terms, index } = input;
  // Without the right contract, nothing says that the token to render exists.
  const blocks: Action[] = ["mint", "render", "physical_request"];
  if (contract === null) {
    out.add("missing", "contract_absent", blocks, "contract");
    return;
  }
  const size = parseUint(contract.editionSize, "contract.editionSize");
  const price = parseUint(contract.priceWei, "contract.priceWei");
  const royalty = parseUint(contract.royaltyBps, "contract.royaltyBps");
  if (contract.chainId !== terms.chainId) {
    out.add("diverged", "chain_differs", ["display", ...blocks], "contract", "terms");
  }
  const matches =
    contract.slug === terms.slug &&
    same(contract.artist, terms.artist) &&
    size === parseUint(terms.editionSize, "terms.editionSize") &&
    royalty === parseUint(terms.royaltyBps, "terms.royaltyBps") &&
    contract.bundleCid === terms.bundleCid;
  if (!matches) {
    out.add("diverged", "contract_differs", blocks, "contract", "terms");
  }
  if (contract.rendererBase !== terms.rendererBase) {
    out.add("diverged", "contract_differs", ["display", ...blocks], "contract", "terms");
  }
  if (price !== parseUint(terms.priceWei, "terms.priceWei")) {
    out.add("diverged", "price_differs", ["mint"], "contract", "terms");
  }
  if (index === null || index.state.chainId !== contract.chainId) return;
  const project = index.state.projects.get(contract.address.toLowerCase());
  const known =
    project?.slug === contract.slug &&
    same(project.artist, contract.artist) &&
    index.state.blocks.some((b) => b.hash === contract.blockHash && b.number >= project.block);
  if (!known) {
    out.add("diverged", "contract_not_indexed", ["display", ...blocks], "contract", "index");
  } else if (index.state.blocks.at(-1)?.hash !== contract.blockHash) {
    out.add("missing", "contract_stale", ["display", "mint"], "contract", "index");
  }
}

interface Ledger {
  receipt: TokenReceipt | null;
  tokenHash: string | null;
  supply: number | null;
}

function checkLedger(input: EditionEvidence, out: Findings): Ledger {
  const { index, contract, terms, tokenId } = input;
  const ledger: Ledger = { receipt: null, tokenHash: null, supply: null };
  const blocks: Action[] = ["mint", "render", "physical_request"];
  if (index === null) {
    out.add("missing", "index_absent", blocks, "index");
    return ledger;
  }
  if (index.state.chainId !== terms.chainId) {
    out.add("diverged", "chain_differs", blocks, "index", "terms");
    return ledger;
  }
  const { state } = index;
  try {
    finalityHeights(state, index.finality);
  } catch (error) {
    if (!(error instanceof IndexError)) throw error;
    // The indexed history is not the final one, so its supply, hashes and owners prove nothing.
    out.add("diverged", "finality_conflict", blocks, "index");
    return ledger;
  }
  if (contract === null) return ledger;
  const address = contract.address.toLowerCase();

  ledger.supply = supplyOf(state, address);
  const size = parseUint(contract.editionSize, "contract.editionSize");
  if (BigInt(ledger.supply) > size) {
    out.add("diverged", "supply_exceeded", ["mint"], "index", "contract");
  } else if (BigInt(ledger.supply) === size) {
    out.add("diverged", "sold_out", ["mint"], "index", "contract");
  }
  if (tokenId === null) return ledger;

  if (!state.tokens.has(tokenKey(address, tokenId))) {
    out.add("missing", "token_absent", ["render", "physical_request"], "index");
    return ledger;
  }
  const hash = resolveTokenHash(state, address, tokenId, index.reads);
  if (hash.status === "resolved") ledger.tokenHash = hash.tokenHash;
  else {
    const conflict = hash.status === "conflicting";
    const code = conflict ? "token_hash_conflict" : "token_hash_unresolved";
    out.add(conflict ? "diverged" : "missing", code, ["render", "physical_request"], "index");
  }
  ledger.receipt = tokenReceipt(state, index.finality, address, tokenId);
  if (ledger.receipt?.ownership !== "finalized" || ledger.receipt.mint !== "finalized") {
    out.add("missing", "index_unconfirmed", ["physical_request"], "index");
  }
  return ledger;
}

function checkRender(
  { render, terms, tokenId }: EditionEvidence,
  ledger: Ledger,
  out: Findings,
): void {
  if (tokenId === null) return;
  if (render === null) {
    // A first render has no receipt yet, so only the print that depends on one is blocked.
    out.add("missing", "render_absent", ["physical_request"], "render");
    return;
  }
  const matches =
    render.outcome === "pass" &&
    render.bundleCid === terms.bundleCid &&
    (ledger.tokenHash === null || render.tokenHash === ledger.tokenHash);
  if (!matches) {
    out.add(
      "diverged",
      "render_differs",
      ["render", "physical_request"],
      "render",
      "terms",
      "index",
    );
  }
}

function checkGrants({ grants, terms, asOf }: EditionEvidence, out: Findings): void {
  const now = parseInstant(asOf, "asOf");
  // Absence must not read as "not revoked".
  if (grants.some((g) => typeof g.revoked !== "boolean")) throw new TermsError("grant.revoked");
  for (const [use, action] of Object.entries(USES) as [Use, Action][]) {
    const own = grants.filter((g) => g.use === use && g.bundleCid === terms.bundleCid);
    const current = own.filter(
      (g) =>
        parseInstant(g.from, "grant.from") <= now &&
        (g.until === null || now < parseInstant(g.until, "grant.until")),
    );
    if (current.some((g) => g.revoked)) out.add("diverged", "grant_revoked", [action], "grants");
    else if (current.length > 0) continue;
    else if (own.length > 0) out.add("diverged", "grant_expired", [action], "grants");
    else out.add("missing", "grant_absent", [action], "grants");
  }
}

function checkRequest(input: EditionEvidence, ledger: Ledger, out: Findings): void {
  const { contract, tokenId, index } = input;
  if (tokenId === null) return;
  const blocks: Action[] = ["physical_request"];
  // A repeated notification has identical content and collapses here.
  const unique = new Map<string, PhysicalRequest>();
  for (const request of input.requests) {
    if (request.tokenId !== tokenId) continue;
    if (contract === null || !same(request.contract, contract.address)) continue;
    unique.set(canonicalize(request), request);
  }
  const [request, ...others] = unique.values();
  if (request === undefined) {
    out.add("missing", "request_absent", blocks, "requests");
    return;
  }
  if (others.length > 0) {
    out.add("diverged", "request_conflict", blocks, "requests");
    return;
  }
  if (request.signature !== "valid") {
    const state = request.signature === "invalid" ? "diverged" : "missing";
    out.add(state, "request_unsigned", blocks, "requests");
  }
  const token = index?.state.tokens.get(tokenKey(request.contract.toLowerCase(), tokenId));
  if (index === null || token === undefined || ledger.supply === null) return;
  const { number, hash } = request.at;
  if (!index.state.blocks.some((b) => b.number === number && b.hash === hash)) {
    out.add("diverged", "request_block_orphaned", blocks, "requests", "index");
  } else if (token.ownerBlock > number) {
    // Also covers a token that left and came back: the request predates the present ownership.
    out.add("diverged", "owner_changed_since_request", blocks, "requests", "index");
  } else if (!same(token.owner, request.requester)) {
    out.add("diverged", "requester_not_owner", blocks, "requests", "index");
  }
}

function checkCache({ cache, index, terms }: EditionEvidence, out: Findings): void {
  if (cache === null || index?.state.chainId !== terms.chainId) return;
  if (reportDrift(index.state, cache).length > 0) {
    out.add("diverged", "cache_differs", [], "cache", "index");
  }
}

const digestOf = (value: unknown): string | null =>
  value === null ? null : structuredDigest("edition-evidence/v1", value);

/**
 * Joins the evidence for one edition and says which actions it gives a reason to stop. Each problem
 * blocks only the actions that depend on it. Nothing is sent, signed, paid or written.
 */
export function reconcile(input: EditionEvidence): EditionReport {
  const { index, artifact } = input;
  const evidence: EditionReport["evidence"] = {
    terms: digestOf(input.terms),
    release: input.release === null ? null : traceDigest(input.release),
    artifact: digestOf(artifact),
    loadChecks: digestOf(input.loadChecks),
    contract: digestOf(input.contract),
    index: digestOf(
      index && {
        chainId: index.state.chainId,
        blocks: index.state.blocks.map((b) => b.hash),
        tokens: [...index.state.tokens],
        finality: index.finality,
        reads: index.reads,
      },
    ),
    cache: digestOf(input.cache),
    render: digestOf(input.render),
    grants: digestOf(input.grants),
    requests: digestOf(input.requests),
  };
  const out = new Findings();
  checkRelease(input, out);
  const artworkCheckedBy = checkArtifact(input, out);
  checkContract(input, out);
  const ledger = checkLedger(input, out);
  checkMetadata(input, ledger, out);
  checkRender(input, ledger, out);
  checkGrants(input, out);
  checkRequest(input, ledger, out);
  checkCache(input, out);
  if (input.tokenId === null) {
    out.add("missing", "token_absent", ["render", "physical_request"], "index");
  }

  const statusOf = (action: Action): EditionReport["actions"][Action] => {
    const codes = out.list.filter((f) => f.blocks.includes(action)).map((f) => f.code);
    const blockers = [...new Set(codes)].sort();
    return { status: blockers.length > 0 ? "blocked" : "eligible", blockers };
  };
  const body = {
    schema: "generatedart.edition-report",
    version: 1,
    asOf: input.asOf,
    evidenceClass:
      input.evidenceClass === "observed" &&
      input.release?.evidenceClass !== "synthetic" &&
      input.loadChecks.every((c) => c.evidenceClass === "observed")
        ? "observed"
        : "synthetic",
    subject: {
      chainId: input.terms.chainId,
      slug: input.terms.slug,
      contract: input.contract?.address.toLowerCase() ?? null,
      tokenId: input.tokenId,
    },
    evidence,
    actions: Object.fromEntries(EVERY.map((a) => [a, statusOf(a)])) as EditionReport["actions"],
    findings: out.list,
    artworkCheckedBy,
    ledger: {
      owner: ledger.receipt?.owner ?? null,
      tokenHash: ledger.tokenHash,
      supply: ledger.supply,
    },
    royalty: "signal_only",
  } as const;
  return { ...body, digest: structuredDigest("edition-report/v1", body) };
}

/** What `royaltyInfo` would return for a sale. An amount asked for, not an amount paid. */
export function royaltySignal(salePriceWei: string, royaltyBps: string): string {
  const amount = royaltyAmount(
    parseUint(salePriceWei, "salePriceWei"),
    parseUint(royaltyBps, "royaltyBps"),
  );
  if (amount === "Overflow") throw new RangeError("royalty overflows uint256");
  return amount.toString();
}

/** A plain-text account of the report for a reviewer. */
export function explain(report: EditionReport): string {
  const { slug, tokenId, chainId } = report.subject;
  const lines = [
    `Edition ${slug} #${tokenId ?? "(next)"} on chain ${chainId}, as of ${report.asOf} (${report.evidenceClass} evidence)`,
  ];
  for (const action of ACTIONS) {
    const { status, blockers } = report.actions[action];
    lines.push(`- ${action}: ${status}${blockers.length > 0 ? ` (${blockers.join(", ")})` : ""}`);
  }
  if (report.artworkCheckedBy.length > 0) {
    const names = report.artworkCheckedBy.map((name) => JSON.stringify(name)).join(", ");
    lines.push(`The scan could not read all of the artwork. Load check recorded by ${names}.`);
  }
  for (const f of report.findings) {
    lines.push("", `${f.code} [${f.state}]`, f.explanation, `Recovery: ${f.recovery}`);
    lines.push(
      `Evidence: ${f.evidence.map((e) => `${e} ${report.evidence[e] ?? "not supplied"}`).join("; ")}`,
    );
  }
  return `${lines.join("\n")}\n`;
}
