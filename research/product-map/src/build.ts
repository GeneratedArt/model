import {
  type Claim,
  type EvidenceRecord,
  resolveEvidence,
  sealRecord,
  sha256,
  sliceLines,
  type SourceRef,
  type Subject,
} from "@generatedart/contracts";
import { findGaps, type Gap } from "./analyse.ts";
import { type Basis, SERVICES, type Statement } from "./claims.ts";
import { extractFacts, type Fact } from "./extract.ts";
import { type Revision, text } from "./revision.ts";

export interface EvidenceFile {
  name: string;
  bytes: Uint8Array;
}

export interface ServiceEntry {
  id: string;
  handlers: string[];
  tests: string[];
  factIds: string[];
  claims: Record<Basis, string[]>;
  /** Only production evidence may change this, and none has been collected. */
  production: "unknown";
}

export interface ProductMap {
  schema: "generatedart.product-map";
  version: 1;
  subject: Subject;
  committedAt: string;
  facts: Fact[];
  gaps: Gap[];
  services: ServiceEntry[];
}

const PRODUCER = "session-04";
const POLICY = "policy-0";

const envelope = (project: string, createdAt: string, synthetic: boolean, derivedFrom: string[]) =>
  ({
    schemaVersion: 1,
    project,
    classification: "public",
    policyVersion: POLICY,
    createdAt,
    provenance: {
      producer: PRODUCER,
      method: "deterministic",
      evidenceClass: synthetic ? "synthetic" : "observed",
      derivedFrom,
    },
  }) as const;

function mediaType(path: string): string {
  if (/\.(ts|mjs|js|astro)$/.test(path)) return "text/javascript";
  if (path.endsWith(".md")) return "text/markdown";
  return "text/plain";
}

/** Pins the lines containing an exact quote. Zero or several matches are errors. */
export function quoteSource(
  revision: Revision,
  subject: Subject,
  project: string,
  createdAt: string,
  path: string,
  quote: string,
): SourceRef {
  const file = revision.files.get(path);
  const source = text(revision, path);
  if (file === undefined || source === undefined) throw new Error(`no such file: ${path}`);
  const at = source.indexOf(quote);
  if (at < 0) throw new Error(`quote not found in ${path}: ${quote}`);
  if (source.includes(quote, at + 1)) throw new Error(`quote is ambiguous in ${path}: ${quote}`);
  const startLine = source.slice(0, at).split("\n").length;
  const endLine = startLine + quote.split("\n").length - 1;
  const bytes = sliceLines(file.bytes, startLine, endLine);
  const key = sha256(`${path}:${startLine}-${endLine}`).slice(7, 31);
  return sealRecord<"SourceRef">({
    ...envelope(project, createdAt, false, []),
    schema: "SourceRef",
    id: `src_web-${key}`,
    origin: {
      kind: "git",
      subject,
      locator: { path, blobSha: file.blobSha, startLine, endLine },
    },
    content: { digest: sha256(bytes), byteLength: bytes.byteLength, mediaType: mediaType(path) },
  });
}

/** Receipts whose inputs were entirely product files. All others used synthetic inputs. */
const OBSERVED_RECEIPTS = new Set(["contracts-build", "release-template"]);

/** A receipt counts only if it names this revision and hashed the same product files. */
export function checkReceipt(revision: Revision, file: EvidenceFile): void {
  const fail = (why: string): never => {
    throw new Error(`receipt ${file.name}: ${why}`);
  };
  const receipt = JSON.parse(new TextDecoder().decode(file.bytes)) as {
    exercise?: unknown;
    product?: { repository?: unknown; revision?: unknown };
    environment?: { networkNamespaceIsolated?: unknown };
    sources?: { path: string; sha256: string }[];
    observations?: unknown[];
  };
  if (receipt.exercise !== file.name) fail("names another exercise");
  if (receipt.product?.repository !== revision.repository) fail("names another repository");
  if (receipt.product?.revision !== revision.revision) fail("names another revision");
  if (receipt.environment?.networkNamespaceIsolated !== true) fail("was not isolated");
  if (!receipt.sources?.length || !receipt.observations?.length) return fail("is empty");
  for (const source of receipt.sources) {
    const known = revision.files.get(source.path);
    if (known === undefined || sha256(known.bytes) !== `sha256:${source.sha256}`) {
      fail(`ran a different ${source.path}`);
    }
  }
}

function receiptSource(project: string, createdAt: string, file: EvidenceFile): SourceRef {
  const digest = sha256(file.bytes);
  return sealRecord<"SourceRef">({
    ...envelope(project, createdAt, !OBSERVED_RECEIPTS.has(file.name), []),
    schema: "SourceRef",
    id: `src_exercise-${file.name}`,
    origin: {
      kind: "document",
      provider: "local",
      documentId: `exercise-${file.name}`,
      revision: digest,
      locator: { tab: null, range: null, startOffset: null, endOffset: null },
    },
    content: { digest, byteLength: file.bytes.byteLength, mediaType: "application/json" },
  });
}

export function buildRecords(
  revision: Revision,
  subject: Subject,
  project: string,
  createdAt: string,
  statements: Statement[],
  receipts: EvidenceFile[],
): EvidenceRecord[] {
  const sources = new Map<string, SourceRef>();
  const claims: Claim[] = [];
  for (const file of receipts) {
    checkReceipt(revision, file);
    const source = receiptSource(project, createdAt, file);
    sources.set(source.id, source);
  }
  for (const item of statements) {
    const linked = [
      ...item.quotes.map((q) => quoteSource(revision, subject, project, createdAt, q.path, q.text)),
      ...(item.receipts ?? []).map((name) => {
        const source = sources.get(`src_exercise-${name}`);
        if (source === undefined) throw new Error(`${item.id}: missing receipt ${name}`);
        return source;
      }),
    ];
    if (item.basis === "exercised" && (item.receipts ?? []).length === 0) {
      throw new Error(`${item.id}: an exercised claim needs a receipt`);
    }
    for (const source of linked) sources.set(source.id, source);
    const claim = sealRecord<"Claim">({
      ...envelope(project, createdAt, item.synthetic ?? false, []),
      schema: "Claim",
      id: `clm_web-${item.id}`,
      subject,
      statement: item.statement,
      kind: item.basis === "unknown" ? "gap" : item.basis === "conflicting" ? "conflict" : "fact",
      basis: item.basis,
      // Nobody but the author has checked these yet.
      status: "pending",
      confidence: item.confidence ?? "high",
      evidence: linked.map((s) => ({ sourceId: s.id, sourceDigest: s.digest })),
      supersedes: [],
      expiresAt: null,
    });
    resolveEvidence(claim, (id) => sources.get(id));
    claims.push(claim);
  }
  const byId = (a: { id: string }, b: { id: string }): number => (a.id < b.id ? -1 : 1);
  return [...[...sources.values()].sort(byId), ...claims.sort(byId)];
}

function servicePrefix(service: string): string[] {
  if (["api", "github-bot", "indexer", "renderer", "capture"].includes(service)) {
    return [`workers/${service}/`];
  }
  const map: Record<string, string[]> = {
    site: ["wrangler.jsonc", ".github/", "site/"],
    app: ["app/"],
    contracts: ["contracts/"],
    "art-template": ["templates/art-template/"],
  };
  return map[service] ?? [];
}

export function buildProductMap(
  revision: Revision,
  subject: Subject,
  statements: Statement[],
): ProductMap {
  const facts = extractFacts(revision);
  const paths = [...revision.files.keys()].sort();
  const services = SERVICES.map((id): ServiceEntry => {
    const prefixes = servicePrefix(id);
    const owns = (path: string): boolean => prefixes.some((p) => path.startsWith(p));
    const claims: Record<Basis, string[]> = {
      documented: [],
      implemented: [],
      configured: [],
      observed: [],
      exercised: [],
      conflicting: [],
      unknown: [],
    };
    for (const s of statements) if (s.service === id) claims[s.basis].push(`clm_web-${s.id}`);
    return {
      id,
      handlers: paths.filter(
        (p) => owns(p) && /\/src\/(index\.ts|.*\.sol|pages\/.*\.astro)$/.test(`/${p}`),
      ),
      tests: paths.filter((p) => owns(p) && /(\.t\.sol|\.test\.[a-z]+|\.spec\.[a-z]+)$/.test(p)),
      factIds: facts.filter((f) => owns(f.path)).map((f) => f.id),
      claims,
      production: "unknown",
    };
  });
  return {
    schema: "generatedart.product-map",
    version: 1,
    subject,
    committedAt: revision.committedAt,
    facts,
    gaps: findGaps(facts),
    services,
  };
}
