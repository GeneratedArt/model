import { crc32, deflateRawSync } from "node:zlib";
import { sha256 } from "@generatedart/security-policy";
import {
  MANIFEST_NAME,
  Redactor,
  ReceiptStore,
  type CollectDeps,
  type Expectation,
  type Manifest,
  type ProviderRecord,
  type Transport,
} from "../src/index.ts";

export interface ZipEntry {
  name: string;
  data: string | Buffer;
  stored?: boolean;
  mode?: number;
  streamed?: boolean;
  /** Overrides that make a deliberately inconsistent archive. */
  claimSize?: number;
  localName?: string;
  crc?: number;
  flags?: number;
  method?: number;
  /** Extra field, written to both headers. */
  extra?: Buffer;
}

/** Test-only writer. It can produce inconsistent headers; real tools do not. */
export function makeZip(
  entries: ZipEntry[],
  opts: { comment?: string; prefix?: Buffer; gap?: Buffer } = {},
): Buffer {
  const local: Buffer[] = opts.prefix ? [opts.prefix] : [];
  const central: Buffer[] = [];
  let at = opts.prefix?.length ?? 0;
  for (const e of entries) {
    const data = Buffer.from(e.data);
    const packed = e.stored ? data : deflateRawSync(data);
    const name = Buffer.from(e.name);
    const localName = Buffer.from(e.localName ?? e.name);
    const flags = e.flags ?? (e.streamed ? 0x808 : 0x800);
    const method = e.method ?? (e.stored ? 0 : 8);
    const crc = e.crc ?? crc32(data);
    const size = e.claimSize ?? data.length;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(flags, 6);
    lh.writeUInt16LE(method, 8);
    if (!e.streamed) {
      lh.writeUInt32LE(crc, 14);
      lh.writeUInt32LE(packed.length, 18);
      lh.writeUInt32LE(size, 22);
    }
    lh.writeUInt16LE(localName.length, 26);
    const extra = e.extra ?? Buffer.alloc(0);
    lh.writeUInt16LE(extra.length, 28);
    const parts = [lh, localName, extra, packed];
    if (e.streamed) {
      const d = Buffer.alloc(16);
      d.writeUInt32LE(0x08074b50, 0);
      d.writeUInt32LE(crc, 4);
      d.writeUInt32LE(packed.length, 8);
      d.writeUInt32LE(size, 12);
      parts.push(d);
    }
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE((3 << 8) | 20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(flags, 8);
    ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(packed.length, 20);
    ch.writeUInt32LE(size, 24);
    ch.writeUInt16LE(name.length, 28);
    ch.writeUInt16LE(extra.length, 30);
    ch.writeUInt32LE(((e.mode ?? 0o100644) << 16) >>> 0, 38);
    ch.writeUInt32LE(at, 42);
    central.push(ch, name, extra);
    local.push(...parts);
    at += parts.reduce((n, b) => n + b.length, 0);
  }
  if (opts.gap) {
    local.push(opts.gap);
    at += opts.gap.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(at, 16);
  end.writeUInt16LE(opts.comment?.length ?? 0, 20);
  return Buffer.concat([...local, cd, end, Buffer.from(opts.comment ?? "")]);
}

export const T0 = 1_800_000_000_000;
export const want: Expectation = {
  repository: "synthetic/fixture",
  repositoryId: 7,
  workflowPath: ".github/workflows/test.yml",
  runId: 1001,
  attempt: 2,
  job: "unit",
  jobId: 90,
  artifactName: "receipts",
  headSha: "a".repeat(40),
  testedSha: "b".repeat(40),
  patchDigest: `sha256:${"c".repeat(64)}`,
  oracleDigest: `sha256:${"d".repeat(64)}`,
  advisory: false,
};

export const TAP = "TAP version 13\nok 1 - adds\nok 2 - subtracts\n1..2\n";
export interface Member {
  path: string;
  data: string | Buffer;
  format: "tap" | "foundry" | "playwright";
}

export function artifact(
  members: Member[] = [{ path: "unit.tap", data: TAP, format: "tap" }],
  over: Partial<Manifest> = {},
): Buffer {
  const identity: Partial<typeof want> = { ...want };
  delete identity.artifactName;
  delete identity.jobId;
  const manifest: Manifest = {
    schema: "generatedart.ci-manifest/v1",
    ...(identity as Omit<typeof want, "artifactName">),
    members: members.map((m) => ({
      path: m.path,
      bytes: Buffer.from(m.data).length,
      sha256: sha256(Buffer.from(m.data)),
      format: m.format,
    })),
    ...over,
  };
  return makeZip([
    { name: MANIFEST_NAME, data: JSON.stringify(manifest) },
    ...members.map((m) => ({ name: m.path, data: m.data })),
  ]);
}

export const API = "api.synthetic.test";
export const BLOB = "blob.synthetic.test";

export function provider(
  bytes: Buffer,
  over: {
    run?: Partial<ProviderRecord["run"]>;
    artifact?: Partial<ProviderRecord["artifact"]>;
    binding?: ProviderRecord["binding"];
  } = {},
): ProviderRecord {
  return {
    run: {
      id: 1001,
      repository: want.repository,
      repositoryId: 7,
      workflowPath: want.workflowPath,
      headSha: want.headSha,
      attempt: 2,
      latestAttempt: 2,
      status: "completed",
      conclusion: "success",
      attemptStartedAt: T0,
      attemptEndedAt: T0 + 60_000,
      ...over.run,
    },
    binding: over.binding ?? {
      schema: "generatedart.ci-producer-binding/v1",
      evidenceClass: "synthetic",
      repositoryId: want.repositoryId,
      runId: want.runId,
      attempt: want.attempt,
      jobId: want.jobId,
      job: want.job,
      artifactId: 55,
      artifactDigest:
        over.artifact?.digest && /^sha256:[0-9a-f]{64}$/iu.test(over.artifact.digest)
          ? over.artifact.digest.toLowerCase()
          : sha256(bytes),
      testedSha: want.testedSha,
      patchDigest: want.patchDigest,
      oracleDigest: want.oracleDigest,
    },
    artifact: {
      id: 55,
      name: "receipts",
      runId: 1001,
      headSha: want.headSha,
      digest: sha256(bytes),
      bytes: bytes.length,
      expired: false,
      createdAt: T0 + 30_000,
      downloadUrl: `https://${API}/artifacts/55/zip`,
      ...over.artifact,
    },
  };
}

export async function* chunks(bytes: Buffer, size = 1000): AsyncGenerator<Buffer> {
  for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size);
}

export interface Seen {
  url: string;
  authorization: string | undefined;
}
/** API answers with a redirect to blob storage, as the real provider does. */
export function transportFor(bytes: Buffer, log: Seen[] = []): Transport {
  return async (url, init) => {
    log.push({ url, authorization: init.headers["authorization"] });
    return new URL(url).hostname === API
      ? {
          status: 302,
          headers: { location: `https://${BLOB}/x?sig=1` },
          body: chunks(Buffer.alloc(0)),
        }
      : { status: 200, headers: { "content-length": String(bytes.length) }, body: chunks(bytes) };
  };
}

export function deps(bytes: Buffer, over: Partial<CollectDeps> = {}): CollectDeps {
  return {
    transport: transportFor(bytes),
    store: new ReceiptStore(":memory:"),
    redactor: new Redactor(),
    transfer: {
      apiHost: API,
      downloadHosts: [BLOB],
      authorization: "Bearer synthetic",
      maxBytes: 1_000_000,
      timeoutMs: 2000,
    },
    ...over,
  };
}
