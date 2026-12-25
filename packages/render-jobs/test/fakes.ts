import { crc32, deflateSync } from "node:zlib";
import { sha256 } from "@generatedart/security-policy";
import {
  processDelivery,
  MemoryLedger,
  type Dependencies,
  type EditionIndex,
  type JobReport,
  type ObjectStore,
  type RenderEvidence,
  type RenderJob,
  type StoredObject,
} from "../src/index.ts";

export const TOKEN = `0x${"ab".repeat(32)}`;
export const CID = `b${"a".repeat(58)}`;
export const previewJob: RenderJob = {
  schema: "generatedart.render-job/v1",
  kind: "preview",
  project: "synthetic-one",
  bundleCid: CID,
  bundleDigest: sha256("synthetic bundle"),
  tokenHash: TOKEN,
  width: 512,
  height: 512,
  edition: null,
};
export const mintJob: RenderJob = {
  ...previewJob,
  kind: "mint",
  edition: { chainId: 1, contract: `0x${"1".repeat(40)}`, tokenId: 7, replaces: null },
};
export const EDITION = `1:0x${"1".repeat(40)}:7`;

/** A complete one-colour greyscale image. */
export function png(width = 512, height = 512, salt = 0, filter = 0): Buffer {
  const chunk = (type: string, body: Buffer) => {
    const out = Buffer.alloc(12 + body.length);
    out.writeUInt32BE(body.length, 0);
    out.write(type, 4, "latin1");
    body.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.writeUInt8(8, 8);
  const row = Buffer.alloc(1 + width, salt);
  row.writeUInt8(filter, 0);
  return Buffer.concat([
    Buffer.from("\x89PNG\r\n\x1a\n", "latin1"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(Array<Buffer>(height).fill(row)))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
export const rendered = (over: Partial<RenderEvidence> = {}): RenderEvidence => ({
  outcome: "rendered",
  pageStatus: 200,
  readiness: "signal",
  tokenHash: TOKEN,
  bundleDigest: previewJob.bundleDigest,
  image: png(),
  ...over,
});

export class FakeStore implements ObjectStore {
  readonly objects = new Map<string, StoredObject>();
  puts = 0;
  fault: "none" | "throw-before" | "throw-after" | "corrupt" | "drop-metadata" | "lose" = "none";
  async putIfAbsent(key: string, object: StoredObject) {
    await Promise.resolve();
    this.puts++;
    if (this.fault === "throw-before") throw new Error("synthetic");
    if (this.fault === "lose") return true;
    if (this.objects.has(key)) return false;
    const bytes = Buffer.from(object.bytes);
    if (this.fault === "corrupt") bytes.writeUInt8(1, bytes.length - 1);
    this.objects.set(key, {
      bytes,
      metadata: this.fault === "drop-metadata" ? {} : object.metadata,
    });
    if (this.fault === "throw-after") throw new Error("synthetic");
    return true;
  }
  get(key: string) {
    return Promise.resolve(this.objects.get(key) ?? null);
  }
}

export class FakeIndex implements EditionIndex {
  readonly rows = new Map<string, string | null>([[EDITION, null]]);
  fault: "none" | "throw-before" | "throw-after" = "none";
  async setImage(id: string, key: string, replaces: string | null) {
    await Promise.resolve();
    if (this.fault === "throw-before") throw new Error("synthetic");
    const known = this.rows.has(id) && this.rows.get(id) === replaces;
    if (known) this.rows.set(id, key);
    if (this.fault === "throw-after") throw new Error("synthetic");
    return known ? 1 : 0;
  }
  image(id: string) {
    return Promise.resolve(this.rows.get(id) ?? null);
  }
}

export function world(
  answer: (job: RenderJob) => RenderEvidence | Promise<RenderEvidence> = () => rendered(),
) {
  const store = new FakeStore();
  const index = new FakeIndex();
  const counts = { renders: 0 };
  const deps: Dependencies = {
    store,
    index,
    ledger: new MemoryLedger(),
    renderer: {
      render: async (job) => {
        counts.renders++;
        return answer(job);
      },
    },
    deadline: () => new Promise(() => undefined),
    maxAttempts: 3,
  };
  return { store, index, counts, deps };
}

/** At-least-once queue with a retry limit and a dead-letter list. */
export async function drain(messages: unknown[], deps: Dependencies) {
  const pending = messages.map((message) => ({ message, attempt: 1 }));
  const reports: JobReport[] = [];
  const dead: unknown[] = [];
  for (let next = pending.shift(); next; next = pending.shift()) {
    const report = await processDelivery(next, deps);
    reports.push(report);
    if (report.delivery === "retry") pending.push({ ...next, attempt: next.attempt + 1 });
    if (report.delivery === "dead-letter") dead.push(next.message);
  }
  return { reports, dead };
}
