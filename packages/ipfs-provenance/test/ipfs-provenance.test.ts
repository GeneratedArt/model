import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { test } from "node:test";
import {
  approve,
  assessAvailability,
  type ApprovedRelease,
  type Blocks,
  buildManifest,
  checkLayout,
  cidFor,
  cidFromBytes,
  decodeNode,
  encodeNode,
  formatCid,
  type GetBlock,
  type ImportParameters,
  importDirectory,
  importFile,
  IpfsError,
  type IpfsErrorCode,
  type LayoutCode,
  parseCid,
  PROFILES,
  type ProviderObservation,
  type ReleaseInput,
  readZip,
  reportRelease,
  restore,
  VerifiedReader,
} from "../src/index.ts";
import { scanFile } from "../src/scan.ts";
import { writeZip, type ZipEntry } from "./zip-writer.ts";

const utf8 = (text: string): Uint8Array => Buffer.from(text);
const throwsCode = (run: () => unknown, code: IpfsErrorCode): void => {
  assert.throws(run, (error) => error instanceof IpfsError && error.code === code);
};
const bytes = (n: number): Uint8Array =>
  Uint8Array.from({ length: n }, (_, i) => (i * 31 + (i >> 8) * 7 + 7) & 255);
const from =
  (...sources: Blocks[]): GetBlock =>
  (cid) =>
    sources.find((s) => s.has(cid))?.get(cid);

const PARAMETERS = PROFILES["legacy-v1"];

interface KnownAnswer {
  name: string;
  parameters: ImportParameters;
  directory: boolean;
  files: { path: string; byteLength: number }[];
  cid: string;
}
const known = JSON.parse(
  fs.readFileSync(path.join(import.meta.dirname, "../fixtures/cid-known-answers.json"), "utf8"),
) as { cases: KnownAnswer[] };

const RENDERER = "https://render.invalid/render";

test("CIDs equal those of the reference importer and read back to the same bytes", () => {
  assert.ok(known.cases.length > 20);
  for (const c of known.cases) {
    const files = new Map(c.files.map((f) => [f.path, bytes(f.byteLength)]));
    const [first = new Uint8Array()] = files.values();
    const made = c.directory
      ? importDirectory(files, c.parameters)
      : importFile(first, c.parameters);
    assert.equal(made.root, c.cid, c.name);
    const reader = new VerifiedReader(from(made.blocks));
    if (c.directory) {
      assert.equal(buildManifest(reader.readDirectory(c.cid)).digest, buildManifest(files).digest);
    } else {
      assert.ok(Buffer.from(first).equals(reader.readFile(c.cid)));
    }
  }
});

test("CID text round-trips and rejects anything not canonical or not supported", () => {
  for (const { cid } of known.cases) assert.equal(formatCid(parseCid(cid)), cid);
  const v0 = "QmbFMke1KXqnYyBBWxB74N4c5SBnJMVAiMNRcGu6x1AwQH";
  const v1 = formatCid({ ...parseCid(v0), version: 1 });
  assert.equal(parseCid(v1).digest, parseCid(v0).digest);
  for (const bad of ["", "Qm", v0.slice(0, -1), v1.toUpperCase(), `${v1}a`, `z${v1.slice(1)}`]) {
    throwsCode(() => parseCid(bad), "cid_invalid");
  }
  // dag-cbor (0x71)
  const cbor = "bafyreigbtj4x7ip5legnfznufuopl4sg4knzc2cof6duas4b3q2fy6swua";
  throwsCode(() => parseCid(cbor), "cid_unsupported");
});

test("binary CIDs and nodes outside the supported subset are refused", () => {
  const binary = (...head: number[]) => Uint8Array.from([...head, ...bytes(32)]);
  assert.equal(cidFromBytes(binary(1, 0x55, 0x12, 0x20)).codec, "raw");
  throwsCode(() => cidFromBytes(binary(3, 0x55, 0x12, 0x20)), "cid_invalid");
  throwsCode(() => cidFromBytes(binary(1, 0x55, 0x12, 0x20).subarray(0, -1)), "cid_invalid");
  throwsCode(() => cidFor(0, "raw", bytes(1)), "parameters_invalid");

  const node = (payload: number[], ...outer: number[]) =>
    Uint8Array.from([...outer, 0x0a, payload.length, ...payload]);
  assert.equal(decodeNode(node([0x08, 1])).kind, "directory");
  throwsCode(() => decodeNode(new Uint8Array()), "node_unsupported");
  throwsCode(() => decodeNode(node([0x08, 4])), "node_unsupported"); // a symlink
  throwsCode(() => decodeNode(node([0x08, 1, 0x10, 5])), "block_malformed"); // data as a number
  throwsCode(() => decodeNode(node([0x08, 1], 0x18, 1)), "block_malformed"); // an unknown field
  throwsCode(() => decodeNode(node([0x08, 1], 0x12, 0)), "block_malformed"); // an empty link
  throwsCode(() => decodeNode(node([0x08, 1]).subarray(0, -1)), "block_malformed");
  // A number that never ends, and a field of the wrong type beside a link that cannot be read.
  throwsCode(
    () => decodeNode(Uint8Array.from([...Array<number>(7).fill(0x80), 0])),
    "block_malformed",
  );
  const foreign = [0x0a, 0x24, 1, 0x55 + 1, 0x12, 0x20, ...Array<number>(32).fill(0), 0x18, 0];
  throwsCode(
    () => decodeNode(Uint8Array.from([0x12, foreign.length, ...foreign, 0x0a, 4, 8, 1, 0x10, 5])),
    "block_malformed",
  );
  // A length past the end, and a wire type that DAG-PB does not use.
  throwsCode(() => decodeNode(Uint8Array.from([0x0a, 0x7f, 0x08, 5])), "block_malformed");
  throwsCode(() => decodeNode(Uint8Array.from([0x0d, 0])), "block_malformed");
});

test("reading stops at wrong node kinds, ambiguous names and the depth limit", () => {
  const leaf = importFile(bytes(10), PARAMETERS);
  const make = (kind: "file" | "directory", names: string[], child = leaf) => {
    const links = names.map((name) => ({ cid: parseCid(child.root), name, size: 10 }));
    const blockSizes = kind === "file" ? names.map(() => 10) : [];
    const block = encodeNode({ kind, data: new Uint8Array(), blockSizes, links });
    const root = formatCid(cidFor(1, "dag-pb", block));
    return { root, blocks: new Map([...child.blocks, [root, block]]) };
  };
  const reader = (made: { blocks: Blocks }, maxDepth = 5) =>
    new VerifiedReader(from(made.blocks), { maxBytes: 1e6, maxBlocks: 100, maxDepth });
  const directory = make("directory", ["a"]);
  throwsCode(() => reader(directory).readFile(directory.root), "path_is_directory");
  throwsCode(() => reader(leaf).readDirectory(leaf.root), "path_is_file");
  const wrapped = make("file", [""], directory);
  throwsCode(() => reader(wrapped).readFile(wrapped.root), "block_malformed");
  // An empty directory where a chunk of no bytes belongs: the sizes agree, the kind does not.
  const nothing = make("directory", []);
  const chunk = { cid: parseCid(nothing.root), name: "", size: 0 };
  const hollow = encodeNode({
    kind: "file",
    data: new Uint8Array(),
    blockSizes: [0],
    links: [chunk],
  });
  const root = formatCid(cidFor(1, "dag-pb", hollow));
  const blocks = new Map([...nothing.blocks, [root, hollow]]);
  throwsCode(() => reader({ blocks }).readFile(root), "block_malformed");
  const twice = make("directory", ["a", "a"]);
  throwsCode(() => reader(twice).readFile(twice.root, "a"), "block_malformed");
  throwsCode(() => reader(twice).readDirectory(twice.root), "path_unsafe");
  const slash = make("directory", ["a/b"]);
  throwsCode(() => reader(slash).readDirectory(slash.root), "block_malformed");

  const folded = make("directory", ["A.js", "a.js"]);
  throwsCode(() => reader(folded).readDirectory(folded.root), "path_unsafe");
  const parent = make("file", [""]);
  assert.equal(reader(parent, 1).readFile(parent.root).length, 10);
  throwsCode(() => reader(parent, 0).readFile(parent.root), "limit_exceeded");
  const empty = { root: "", blocks: new Map<string, Uint8Array>() };
  const bottom = make("directory", [], { ...empty, root: leaf.root });
  const deep = make("directory", ["a"], make("directory", ["b"], bottom));
  assert.equal(reader(deep, 2).readDirectory(deep.root).size, 0);
  throwsCode(() => reader(deep, 1).readDirectory(deep.root), "limit_exceeded");
});

test("changed import parameters change the CID of identical bytes", () => {
  const files = new Map([["index.html", bytes(600)]]);
  const base = PROFILES["legacy-v1"];
  const variants: ImportParameters[] = [
    base,
    { ...base, chunkSize: 256 },
    { ...base, chunkSize: 256, maxLinks: 2 },
    { ...base, rawLeaves: false },
    PROFILES["legacy-v0"],
  ];
  assert.equal(new Set(variants.map((p) => importDirectory(files, p).root)).size, variants.length);
  throwsCode(() => importFile(bytes(1), { ...base, chunkSize: 0 }), "parameters_invalid");
  throwsCode(() => importFile(bytes(1), { ...base, cidVersion: 0 }), "parameters_invalid");
});

test("a path deeper than can be read back is refused", () => {
  const nested = (depth: number) => new Map([[`${"d/".repeat(depth)}f`, bytes(1)]]);
  const made = importDirectory(nested(31), PARAMETERS);
  assert.equal(new VerifiedReader(from(made.blocks)).readDirectory(made.root).size, 1);
  for (const depth of [32, 32_000]) {
    throwsCode(() => importDirectory(nested(depth), PARAMETERS), "limit_exceeded");
    throwsCode(() => buildManifest(nested(depth)), "limit_exceeded");
  }
});

test("a directory large enough to be sharded is refused rather than given a wrong CID", () => {
  const files = new Map(
    Array.from({ length: 4000 }, (_, i) => [`${i}-${"x".repeat(60)}`, bytes(1)]),
  );
  throwsCode(() => importDirectory(files, PROFILES["legacy-v1"]), "node_unsupported");
});

test("missing, altered and substituted blocks are distinct errors", () => {
  const { root, blocks } = importFile(bytes(1000), { ...PROFILES["legacy-v1"], chunkSize: 100 });
  const child = [...blocks.keys()].find((cid) => cid !== root) ?? "";
  const without = new Map(blocks);
  without.delete(child);
  throwsCode(() => new VerifiedReader(from(without)).readFile(root), "block_missing");
  const altered = new Map(blocks).set(
    child,
    bytes(100).map((b) => b ^ 1),
  );
  throwsCode(() => new VerifiedReader(from(altered)).readFile(root), "block_mismatch");
  const limits = { maxBytes: 500, maxBlocks: 100, maxDepth: 5 };
  throwsCode(() => new VerifiedReader(from(blocks), limits).readFile(root), "limit_exceeded");
  // The limit is for one read. Repeating a read that fits never runs out.
  const small = importFile(bytes(400), PARAMETERS);
  const reader = new VerifiedReader(from(small.blocks), limits);
  for (let i = 0; i < 200; i++) assert.equal(reader.readFile(small.root).length, 400);
});

test("a node whose declared sizes do not match its children is malformed", () => {
  const leaf = importFile(bytes(10), PROFILES["legacy-v1"]);
  const read = (size: number): Uint8Array => {
    const links = [{ cid: parseCid(leaf.root), name: "", size: 10 }];
    const node = encodeNode({ kind: "file", data: new Uint8Array(), blockSizes: [size], links });
    const root = formatCid(cidFor(1, "dag-pb", node));
    return new VerifiedReader(from(leaf.blocks, new Map([[root, node]]))).readFile(root);
  };
  assert.equal(read(10).length, 10);
  throwsCode(() => read(9), "block_malformed");
});

test("a directory link that would leave the directory is refused", () => {
  const leaf = importFile(bytes(10), PROFILES["legacy-v1"]);
  const directory = (name: string, child: { root: string; blocks: Blocks }) => {
    const links = [{ cid: parseCid(child.root), name, size: 10 }];
    const node = encodeNode({ kind: "directory", data: new Uint8Array(), blockSizes: [], links });
    const root = formatCid(cidFor(1, "dag-pb", node));
    return { root, blocks: new Map([...child.blocks, [root, node]]) };
  };
  const read = (made: { root: string; blocks: Blocks }) =>
    new VerifiedReader(from(made.blocks)).readDirectory(made.root);
  assert.deepEqual([...read(directory("a", directory("b", leaf))).keys()], ["a/b"]);
  for (const name of ["..", ".", "a\\b", "a\u0000"]) {
    throwsCode(() => read(directory(name, leaf)), "path_unsafe");
    throwsCode(() => read(directory(name, directory("passwd", leaf))), "path_unsafe");
  }
});

test("a ZIP entry hidden inside another entry is refused", () => {
  const inner: ZipEntry = { name: "inner", bytes: utf8("x") };
  const local = writeZip([inner]).subarray(0, 30 + inner.name.length + 1);
  const zip = Buffer.from(writeZip([{ name: "outer", bytes: local }, inner]));
  assert.equal(readZip(zip).size, 2);
  // Point the second entry at the copy that is stored as the first entry's content.
  zip.writeUInt32LE(30 + "outer".length, zip.lastIndexOf("PK\u0001\u0002") + 42);
  throwsCode(() => readZip(zip), "zip_unsafe");
});

test("ZIP reading returns exact files and refuses hostile archives", () => {
  const a: ZipEntry = { name: "a/b.txt", bytes: utf8("hello hello hello"), deflate: true };
  const files = readZip(
    writeZip([a, { name: "a/", bytes: utf8("") }, { name: "c", bytes: utf8("") }]),
  );
  assert.deepEqual([...files.keys()], ["a/b.txt", "c"]);
  assert.equal(Buffer.from(files.get("a/b.txt") ?? []).toString(), "hello hello hello");
  const refuse = (entries: ZipEntry[], code: IpfsErrorCode): void => {
    throwsCode(() => readZip(writeZip(entries)), code);
  };
  for (const name of ["../x", "/x", "a//b", "a\\b", "a/./b", "a\u0000b"]) {
    refuse([{ ...a, name }], "path_unsafe");
  }
  refuse([a, a], "zip_unsafe");
  refuse([a, { ...a, name: "A/B.txt" }], "path_unsafe");
  refuse([a, { ...a, name: "a" }], "path_unsafe");
  refuse([{ ...a, mode: 0o120777 }], "zip_unsafe");
  refuse([{ ...a, crc: 1 }], "zip_malformed");
  refuse([{ ...a, size: 3 }], "zip_malformed");
  refuse([{ ...a, localName: "x/y.txt" }], "zip_malformed");
  refuse([{ ...a, flags: 1 }], "zip_unsupported");
  // The local header disagrees with the central one on CRC, packed size, size or flags.
  for (const at of [14, 18, 22]) refuse([{ ...a, local: [[at, 7]] }], "zip_malformed");
  refuse([{ ...a, local: [[6, 0x0008_0800]] }], "zip_malformed");
  const deferred: [number, number][] = [14, 18, 22].map((at) => [at, 0]);
  const plain = { name: "n", bytes: utf8("x") };
  const values = [crc32(plain.bytes), 1, 1];
  const streamed = (descriptor: number[]) => ({ ...plain, flags: 8, local: deferred, descriptor });
  for (const signature of [[], [0x08074b50]]) {
    assert.equal(readZip(writeZip([streamed([...signature, ...values]), a])).size, 2);
  }
  for (const wrong of [[], [1, 1, 1], [values[0]!, 2, 1], [values[0]!, 1, 2]]) {
    refuse([streamed(wrong), a], "zip_malformed");
  }
  // Names that another reader would take from elsewhere or decode differently.
  refuse([{ ...a, extra: Uint8Array.from([0x75, 0x70, 1, 0, 1]) }], "zip_unsafe");
  refuse([{ ...a, extra: Uint8Array.from([1, 2, 9, 0]) }], "zip_malformed");
  refuse([{ ...a, extra: Uint8Array.from([1, 2, 3]) }], "zip_malformed");
  assert.equal(readZip(writeZip([{ ...a, extra: Uint8Array.from([1, 2, 0, 0]) }])).size, 1);
  refuse([{ ...a, name: "é" }], "zip_unsafe");
  assert.equal(readZip(writeZip([{ ...a, name: "é", flags: 0x800 }])).size, 1);
  // Bytes after the compressed stream, an entry missing from the directory, and a comment.
  const padded = Buffer.concat([deflateRawSync(utf8("x")), utf8("more")]);
  refuse([{ ...plain, raw: padded, method: 8 }], "zip_malformed");
  const pair = Buffer.from(writeZip([plain, a]));
  const record = pair.length - 22;
  const second = pair.lastIndexOf("PK\u0001\u0002");
  const firstOnly = pair.indexOf("PK\u0001\u0002");
  const hiding = Buffer.concat([pair.subarray(0, firstOnly), pair.subarray(second)]);
  for (const at of [8, 10]) hiding.writeUInt16LE(1, record - (second - firstOnly) + at);
  throwsCode(() => readZip(hiding), "zip_malformed");
  const whole = Buffer.from(writeZip([a]));
  const loose = [whole.subarray(0, -22), utf8("?"), whole.subarray(-22)];
  throwsCode(() => readZip(Buffer.concat(loose)), "zip_malformed");
  // `git archive` writes the commit ID as a comment. One that holds an end record is ambiguous.
  const commented = (length: number, comment: Uint8Array): Buffer => {
    const out = Buffer.concat([writeZip([a]), comment]);
    out.writeUInt16LE(length, out.length - comment.length - 2);
    return out;
  };
  assert.equal(readZip(commented(40, utf8("a".repeat(40)))).size, 1);
  const inner = writeZip([plain]).subarray(-22);
  for (const [length, comment] of [
    [2, utf8("c")],
    [0, utf8("c")],
    [22, inner],
    [4, inner.subarray(0, 4)],
  ] as const) {
    throwsCode(() => readZip(commented(length, comment)), "zip_malformed");
  }
  refuse([{ ...a, local: deferred }], "zip_malformed");
  refuse([{ ...a, flags: 8, local: [[14, 7]] }], "zip_malformed");
  refuse([{ name: "d/", bytes: utf8("x") }], "zip_malformed");
  // One entry of one byte, damaged at a fixed place. The end record is the last 22 bytes.
  const damaged = (edit: (zip: Buffer, end: number, central: number) => void): void => {
    const plain = Buffer.from(writeZip([{ name: "n", bytes: utf8("x") }]));
    edit(plain, plain.length - 22, plain.indexOf("PK\u0001\u0002"));
    readZip(plain);
  };
  damaged(() => undefined);
  const cases: [(zip: Buffer, end: number, central: number) => void, IpfsErrorCode][] = [
    [(z, end) => z.writeUInt32LE(z.length, end + 16), "zip_malformed"], // directory out of bounds
    [(z, end) => z.writeUInt32LE(0, end + 16), "zip_malformed"], // no directory there
    [(z, _, central) => z.writeUInt32LE(0, central), "zip_malformed"], // wrong signature
    [(z, end) => z.writeUInt32LE(0xffffffff, end + 8), "zip_unsupported"], // ZIP64
    [(z, end) => z.writeUInt16LE(1, end + 4), "zip_unsupported"], // a second disk
    [(z, end) => z.writeUInt16LE(0, end + 8) && z.writeUInt16LE(0, end + 10), "zip_malformed"],
    [(z, _, central) => (z[30] = z[central + 46] = 0xff), "zip_unsafe"], // not UTF-8
    [
      // The same with the UTF-8 flag set, so that only the bytes are wrong.
      (z, _, central) => {
        z[7] = z[central + 9] = 8;
        z[30] = z[central + 46] = 0xff;
      },
      "zip_unsafe",
    ], // not UTF-8
    [(z, _, central) => (z[8] = z[central + 10] = 1), "zip_unsupported"], // unknown compression
  ];
  for (const [edit, code] of cases)
    throwsCode(() => {
      damaged(edit);
    }, code);
  const zip = writeZip([a]);
  throwsCode(() => readZip(zip, { maxEntries: 0, maxTotalBytes: 100 }), "limit_exceeded");
  throwsCode(() => readZip(zip.subarray(0, -1)), "zip_malformed");
  throwsCode(() => readZip(zip, { maxEntries: 1, maxTotalBytes: 5 }), "limit_exceeded");
});

// A synthetic release. `HASH` stands in for the value the Minted event would carry.
const HASH = `0x${"ab".repeat(32)}`;
const artwork: ZipEntry[] = [
  { name: "index.html", bytes: utf8('<script type="module" src="./js/main.js"></script>') },
  {
    name: "js/main.js",
    bytes: utf8('import { draw } from "./lib/draw.js"; draw();'),
    deflate: true,
  },
  { name: "js/lib/draw.js", bytes: utf8("export const draw = () => {};") },
  { name: "preview.png", bytes: bytes(400) },
];
const bundleZip = writeZip(artwork);
const bundle = restore(approve(bundleZip, PARAMETERS), bundleZip, "clear");
const metadataEntry = (over: object = {}): ZipEntry => ({
  name: "0.json",
  bytes: utf8(
    JSON.stringify({
      name: "Synthetic #0",
      image: `ipfs://${bundle.root}/preview.png`,
      animation_url: `${RENDERER}?cid=${bundle.root}&hash=${HASH}`,
      ...over,
    }),
  ),
});
const metadataZip = writeZip([metadataEntry()]);
const metadata = restore(approve(metadataZip, PARAMETERS), metadataZip, "clear");
const approved: ApprovedRelease = {
  bundle: approve(bundleZip, PARAMETERS),
  metadata: approve(metadataZip, PARAMETERS),
};
const provider = (
  name: string,
  getBlock: GetBlock | null,
  over: Partial<ProviderObservation> = {},
): ProviderObservation => ({
  provider: name,
  operator: `operator-of-${name}`,
  observedAt: "2026-12-24T00:00:00.000Z",
  acknowledged: true,
  getBlock,
  ...over,
});
const everything = from(bundle.blocks, metadata.blocks);
const release = (over: Partial<ReleaseInput> = {}): ReleaseInput => ({
  approved,
  published: { bundleCid: bundle.root, metadataCid: metadata.root },
  renderer: RENDERER,
  tokens: [{ tokenId: "0", tokenHash: HASH }],
  providers: [provider("one", everything), provider("two", everything)],
  ...over,
});
const codes = (input: ReleaseInput): LayoutCode[] =>
  reportRelease(input).layout.findings.map((f) => f.code);

test("a complete release verifies, and says nothing about safety, rights or replay", () => {
  const report = reportRelease(release());
  assert.deepEqual(report.integrity, { status: "verified", findings: [] });
  assert.deepEqual(report.layout, { status: "resolves", findings: [] });
  assert.equal(report.availability.status, "redundant");
  assert.equal(report.safety, "not_assessed");
  assert.equal(report.replay, "not_assessed");
  assert.deepEqual(report.rights, { status: "not_assessed", evidence: null });
  const denied = reportRelease(release({ rights: { status: "denied", evidence: "dec_x" } }));
  assert.equal(denied.rights.status, "denied");
  assert.equal(denied.integrity.status, "verified");
});

test("one ZIP used for both CIDs fails", () => {
  const zipped = importFile(bundleZip, PARAMETERS);
  const report = reportRelease(
    release({
      published: { bundleCid: zipped.root, metadataCid: zipped.root },
      providers: [provider("one", from(zipped.blocks))],
    }),
  );
  assert.equal(report.availability.status, "single_source");
  assert.equal(report.integrity.status, "mismatch");
  assert.deepEqual(report.integrity.findings, [
    "bundle_cid_differs",
    "metadata_reuses_bundle",
    "metadata_cid_differs",
  ]);
  assert.deepEqual(
    report.layout.findings.map((f) => [f.code, f.cause]),
    [
      ["archive_not_directory", null],
      ["metadata_unresolved", "path_is_file"],
    ],
  );
});

test("an acknowledgement alone establishes nothing", () => {
  const report = reportRelease(release({ providers: [provider("one", null)] }));
  assert.equal(report.availability.status, "unknown");
  assert.equal(report.availability.results[0]?.retrieval, "not_attempted");
  assert.equal(report.integrity.status, "unknown");
  assert.equal(report.layout.status, "unknown");
});

test("availability counts operators that returned verifiable bytes", () => {
  const status = (...providers: ProviderObservation[]) =>
    reportRelease(release({ providers })).availability;
  const one = provider("one", everything);
  const repeated = status(one, one);
  assert.equal(repeated.status, "single_source");
  assert.deepEqual(repeated.duplicateProviders, ["one"]);
  assert.equal(
    status(one, provider("mirror", everything, { operator: "operator-of-one" })).status,
    "single_source",
  );
  throwsCode(() => status(one, { ...one, operator: "someone-else" }), "parameters_invalid");
  const shouted = { ...one, provider: " ONE", operator: "Operator-of-One " };
  assert.equal(status(one, shouted).status, "single_source");
  assert.deepEqual(status(one, shouted).duplicateProviders, ["one"]);
  throwsCode(() => status(one, { ...shouted, operator: "else" }), "parameters_invalid");
  const hidden = { ...one, provider: "two", operator: "operator-\u200bof-one" };
  assert.equal(status(one, hidden).status, "single_source");
  const wide = (gap: string) => ({ ...one, provider: gap, operator: `the${gap}one` });
  assert.equal(status(wide(" x "), wide("  x  ")).status, "single_source");
  throwsCode(() => status(one, { ...one, provider: "two", operator: " " }), "parameters_invalid");
  assert.equal(status(one, provider("two", null)).status, "single_source");
  const wrong = status(
    one,
    provider("two", () => bytes(9)),
  );
  assert.equal(wrong.status, "single_source");
  assert.equal(wrong.results[1]?.retrieval, "corrupt");
  const partial = status(provider("two", from(bundle.blocks)));
  assert.equal(partial.status, "unavailable");
  assert.equal(partial.results[0]?.retrieval, "incomplete");
});

test("a complete outage is unavailable, and content still restores offline from approved bytes", () => {
  const down = [provider("one", () => undefined), provider("two", () => undefined)];
  const report = reportRelease(release({ providers: down }));
  assert.equal(report.availability.status, "unavailable");
  assert.deepEqual(report.integrity, { status: "unknown", findings: ["bytes_not_retrieved"] });
  assert.equal(report.layout.status, "unknown");
  assert.equal(restore(approved.bundle, bundleZip, "clear").root, bundle.root);
  const local = provider("restored", from(bundle.blocks, metadata.blocks));
  assert.equal(reportRelease(release({ providers: [...down, local] })).layout.status, "resolves");
});

test("recovery refuses revoked, unknown-status and altered material", () => {
  const refuse = (run: () => unknown): void => {
    throwsCode(run, "recovery_refused");
  };
  refuse(() => restore(approved.bundle, bundleZip, "revoked"));
  refuse(() => restore(approved.bundle, bundleZip, "unknown"));
  refuse(() => restore(approved.bundle, metadataZip, "clear"));
  refuse(() => restore({ ...approved.bundle, cid: metadata.root }, bundleZip, "clear"));
  const parameters = { ...PARAMETERS, chunkSize: 16 };
  refuse(() => restore({ ...approved.bundle, parameters }, bundleZip, "clear"));
  refuse(() => restore({ ...approved.bundle, manifestDigest: "sha256:0" }, bundleZip, "clear"));
});

test("repacking changes the archive digest but not the manifest or the CID", () => {
  const repacked = approve(writeZip([...artwork].reverse()), PARAMETERS);
  assert.notEqual(repacked.archiveSha256, approved.bundle.archiveSha256);
  assert.equal(repacked.manifestDigest, approved.bundle.manifestDigest);
  assert.equal(repacked.cid, approved.bundle.cid);
  // The same files in another archive are still not the archive that was reviewed.
  const other = writeZip([...artwork].reverse());
  throwsCode(() => restore(approved.bundle, other, "clear"), "recovery_refused");
});

test("a wrong root is reported even when every block verifies", () => {
  const report = reportRelease(
    release({ published: { bundleCid: metadata.root, metadataCid: metadata.root } }),
  );
  assert.equal(report.integrity.status, "mismatch");
  assert.deepEqual(
    report.layout.findings.map((f) => f.code),
    ["entry_unresolved", "metadata_wrong_release"],
  );
});

const withMetadata = (entry: ZipEntry): LayoutCode[] => {
  const made = importDirectory(new Map([[entry.name, entry.bytes]]), PARAMETERS);
  const providers = [provider("one", from(made.blocks, bundle.blocks))];
  return codes(
    release({ published: { bundleCid: bundle.root, metadataCid: made.root }, providers }),
  );
};

test("metadata must resolve and match the token and the release", () => {
  const url = (cid: string, hash: string) => ({
    animation_url: `${RENDERER}?cid=${cid}&hash=${hash}`,
  });
  assert.deepEqual(withMetadata(metadataEntry()), []);
  assert.deepEqual(withMetadata({ ...metadataEntry(), name: "1.json" }), ["metadata_unresolved"]);
  assert.deepEqual(withMetadata({ name: "0.json", bytes: utf8("[]") }), ["metadata_malformed"]);
  assert.deepEqual(withMetadata(metadataEntry(url(metadata.root, HASH))), [
    "metadata_wrong_release",
  ]);
  assert.deepEqual(withMetadata(metadataEntry(url(bundle.root, "0x00"))), ["metadata_wrong_token"]);
  assert.deepEqual(withMetadata(metadataEntry({ animation_url: null })), ["metadata_unbound"]);
  // The renderer reads the first of a repeated parameter, so a later good one must not rescue it.
  const good = `cid=${bundle.root}&hash=${HASH}`;
  const animation = (rest: string): LayoutCode[] =>
    withMetadata(metadataEntry({ animation_url: `${RENDERER}${rest}` }));
  for (const elsewhere of [
    `https://other.example/art?${good}`,
    `data:text/html,x?${good}`,
    `${RENDERER}/../x?${good}`,
    `${RENDERER}#?${good}`,
    ` ${RENDERER}?${good}`,
  ]) {
    const codes = withMetadata(metadataEntry({ animation_url: elsewhere }));
    assert.ok(codes.includes("metadata_wrong_renderer"), elsewhere);
  }
  const once = Buffer.from(metadataEntry().bytes).toString();
  const twice = (extra: string) => ({ name: "0.json", bytes: utf8(once.replace("{", extra)) });
  assert.deepEqual(withMetadata(twice('{"image":"x",')), ["metadata_malformed"]);
  assert.deepEqual(withMetadata(twice('{"im\\u0061ge":"x",')), ["metadata_malformed"]);
  assert.deepEqual(withMetadata(twice('{"a":{"name":"image\\":","image":[{"a":1},{"a":1}]},')), []);
  assert.deepEqual(animation(`?cid=${metadata.root}&hash=0x00&${good}`), [
    "metadata_ambiguous",
    "metadata_wrong_release",
    "metadata_wrong_token",
  ]);
  assert.deepEqual(animation(`?${good}&hash=0x00`), ["metadata_ambiguous"]);
  assert.deepEqual(animation(`?${good}&%63id=x`), ["metadata_ambiguous"]);
  assert.deepEqual(animation(`#?${good}`), ["metadata_wrong_renderer", "metadata_unbound"]);
  assert.deepEqual(withMetadata(metadataEntry({ image: "https://x.invalid/a.png" })), [
    "metadata_reference_unresolved",
  ]);
  const gone = metadataEntry({ image: `ipfs://${bundle.root}/gone.png` });
  assert.deepEqual(withMetadata(gone), ["metadata_reference_unresolved"]);
  assert.deepEqual(codes(release({ tokens: [{ tokenId: "0", tokenHash: null }] })), [
    "metadata_unbound",
  ]);
  assert.deepEqual(codes(release({ published: { bundleCid: bundle.root, metadataCid: null } })), [
    "metadata_absent",
  ]);
});

// Chromium requested `gone` for every page in the first list and for none in the second.
test("the scan sees every script that a browser loads", () => {
  const scan = (html: string): string[] => {
    const made = importDirectory(new Map([["index.html", utf8(html)]]), PARAMETERS);
    const roots = { bundleCid: made.root, metadataCid: null, renderer: RENDERER, tokens: [] };
    return checkLayout(new VerifiedReader(from(made.blocks)), roots)
      .filter((f) => f.code !== "metadata_absent")
      .map((f) => f.path);
  };
  const load = '<script src="gone"></script>';
  for (const html of [
    `<script>var a="<!--";</script>${load}<!-- end -->`,
    `<!-->${load}<!-- end -->`,
    `<!--->${load}<!-- end -->`,
    `<!-- a --!>${load}<!-- end -->`,
    `<title><!--</title>${load}<!-- end -->`,
    `<img alt="<!--">${load}<!-- end -->`,
    `<img alt=">" alt='<!--'>${load}`,
    `<!doctype html>${load}`,
    `</ x>${load}`,
    `<title\u00a0><!-- </title\u00a0> -->${load}<title></title>`,
    `</p title="<!--">${load}<!-- end -->`,
    `<svg><title>${load}</title></svg>`,
    `<svg/><title><!--</title>${load}<!-- end -->`,
    `<svg></svg><title><!--</title>${load}<!-- end -->`,
    `<style>/*</style>${load}`,
    `a < b ${load}`,
    `<SCRIPT\nSRC = gone ></SCRIPT >`,
    `<script>1</scripty></script>${load}`,
    `<img src="gone" src="x">`,
    `<p style="background:url(gone)">`,
    "<script type=module>`\n/*`; import './gone'; /* */</script>",
    "<script type=module>x = 1 /*\n// */ import './gone'</script>",
    "<script type=module>a = '\\\n/*'; import './gone'; /* */</script>",
  ]) {
    assert.deepEqual(scan(html), ["gone"], html);
  }
  for (const html of [
    `<!-- ${load} -->`,
    `<!-- ${load}`,
    `<textarea>${load}</textarea>`,
    `<script src="gone"`,
    `<img alt="<script src='gone'>">`,
    `<a href="gone">x</a>`,
    "<script type=module>// it's `quoted`\n/* ` */\n// import './gone'\n</script>",
  ]) {
    assert.deepEqual(scan(html), [], html);
  }
});

test("what the scan cannot read is never called clean", () => {
  const status = (files: Record<string, string>): string => {
    const all = Object.entries(files).map(([name, text]) => [name, utf8(text)] as const);
    const made = importDirectory(new Map(all), PARAMETERS);
    const published = { bundleCid: made.root, metadataCid: metadata.root };
    const providers = [provider("one", from(made.blocks, metadata.blocks))];
    const { layout } = reportRelease(release({ published, providers }));
    const own = layout.findings.filter((f) => !f.code.startsWith("metadata_"));
    if (own.length === 0) return "clean";
    return own.every((f) => f.code === "scan_incomplete") ? "unknown" : "broken";
  };
  const load = '<script src="gone"></script>';
  const script = (code: string): string => `<script type=module>${code}</script>`;
  // When this was written, Chromium requested `gone` for most of these. The others are ambiguous, or need an element or a
  // worker that the page lacks.
  for (const html of [
    `<noscript><title></noscript>${load}`,
    `<noscript><!--</noscript>${load}`,
    `<noscript><p title="</noscript>${load}">`,
    `<noscript><p title="</noscript>${load}`,
    '<svg><style><img src="gone"></style></svg>',
    `<svg><script><p>${load}</p></script></svg>`,
    `<svg><script href="gone"/></svg>`,
    `<svg><p><script/>import("./gone")</script>`,
    `<svg><title></svg><title></title><style></title></svg>${load}</style>`,
    `<svg><![CDATA[><!--]]></svg>${load}`,
    `<![CDATA[<img src="gone">`,
    `<frameset><title>${load}</title>`,
    `<select><title></select>${load}`,
    `<script><!-- <script></script><title></script>${load}</title>`,
    '<base href="sub/"><img src="x.png">',
    `<p>\0${load.replaceAll("gone", "x.png")}`,
    "<meta http-equiv=refresh content='0;url=gone'>",
    `<img src="x.png" onload="import('./go'+'ne')">`,
    '<img srcset="gone 2x">',
    `<iframe srcdoc='${load}'></iframe>`,
    '<img src="go&#110;e">',
    '<p style="background:&#117;rl(gone)">',
    "<style>p{background:\\75 rl(gone)}</style>",
    '<style>@import/**/"gone";</style>',
    '<style>p{background:image-set("gone" 1x)}</style>',
    '<style>p{background:url("go\\6e e")}</style>',
    script("import './\\x67one'"),
    script("import(`./gone`)"),
    script("s = 'export a//'; import './gone'"),
    script("s = 'import //'; import './gone'"),
    "<script>s = 'import //'; import('./gone')</script>",
    script("import('./x.png' + 'gone')"),
    script("({ ...import('./gone') })"),
    script("export { 'a b' as a } from './gone'"),
    script("import { import as a } from './gone'"),
    script("new Worker/**/('gone')"),
    '<script type="speculationrules">{"prefetch":[{"urls":["gone"]}]}</script>',
    '<script type="importmap">{"imports":{"./a.js":"./gone"}}</script>',
    '<script type="importmap">{</script>',
    "<style>p{background:u\\rl(gone)}</style>",
    '<svg><image><set attributeName="href" to="gone"/></image></svg>',
    `<img src="x.png" onload="&#105;mport('./gone')">`,
    script("const u = './gone'; import(u)"),
    script("import { 'a b' as a } from './gone'"),
    script("new URL(`gone`, import.meta.url)"),
    script("new Worker(`gone`)"),
    "<script>importScripts('a', 'gone')</script>",
  ]) {
    assert.notEqual(status({ "index.html": html, "x.png": "x" }), "clean", html);
  }
  for (const code of [
    "import { /** The A. */ a } from './gone'",
    "import {\n a, // it's\n b, // \"b\"\n c, // c;\n d, // d()\n e, // e=1\n f, // f\n} from './gone'",
    "import /* x */ './gone'",
    "import(/* webpackChunkName: \"x\" */ './gone')",
    "export * from './gone'",
    "import déjà from './gone'",
    "import a from './it\"s'",
  ]) {
    assert.equal(status({ "index.html": script(code) }), "broken", code);
  }
  for (const css of ['@import"gone.css"', "@import url(gone.css)", "p{background:url( gone )}"]) {
    assert.equal(status({ "index.html": `<style>${css}</style>` }), "broken", css);
  }
  assert.equal(status({ "index.html": '<frame src="gone">' }), "broken");
  // Code under another name is loaded all the same.
  const named = { "a.txt": "import './gone'", "a.svg": "<svg/>", "a.png": "x" };
  for (const html of [
    '<script src="a.txt"></script>',
    '<iframe src="a.svg"></iframe>',
    '<link rel=stylesheet href="a.txt">',
    "<style>@import url(a.txt)</style>",
    script("import './a.txt'"),
  ]) {
    assert.equal(status({ ...named, "index.html": html }), "unknown", html);
  }
  for (const html of [
    '<img src="a.svg">',
    '<link rel=icon href="a.png">',
    "<style>p{background:url(a.png)}</style>",
  ]) {
    assert.equal(status({ ...named, "index.html": html }), "clean", html);
  }
  // Chromium asks for this one, whatever the first relation says.
  const twice = "<link rel=canonical rel=stylesheet href=gone>";
  assert.equal(status({ "index.html": twice }), "unknown");
  assert.equal(status({ "index.html": '<body background="gone">' }), "broken");
  assert.equal(status({ "index.html": '<svg><feImage href="gone"/></svg>' }), "broken");
  // Ordinary pages stay readable.
  for (const html of [
    "<!doctype html><title>a</title><!-- <script src=gone></script> --><p>1 < 2</p>",
    "<svg><title>a</title><defs><style>p{fill:url(#a)}</style></defs></svg><script>a<b</script>",
    '<noscript>Please enable scripts</noscript><script>if (a<b) { c("</p>") }</script>',
    "<select><option>a</select><!-- <p> --><svg/><!-- <p> -->",
    script("export const a = 1; export { a }; export default a; import.meta.env; a.import(1)"),
    script("new URL('./', import.meta.url); const importance = $import"),
    '<style>p{content:"\\201C"}</style>',
    "<style>/* url(gone) */p{color:red}</style>",
    "<style>p{background:url(data:image/png;base64,/*x)}</style>",
    '<link rel="canonical" href="https://x.invalid/"><link rel="dns-prefetch preconnect" href="//x.invalid">',
    '<iframe src="about:blank"></iframe>',
    "<script>r({'../internals/export':50},e('./import')) // to import from 'x'</script>",
    "<script>g = /^import(?:\\s)/; h = /import(.*)/</script>",
    "<script>typeof importScripts; new Worker(blob); a.importScripts || b</script>",
    script("f() // used to export a scalar, or export { a }\ng() // we import a file"),
    script("a = 'an import or export of { a }'; import.meta.env.BASE"),
    '<script type="x-shader/x-vertex">import("./gone")</script>',
    '<a href="x?a=1&copy;">a</a><img alt="&lt;" src="data:,a&amp;b">',
  ]) {
    assert.equal(status({ "index.html": html }), "clean", html);
  }
});

test("an incomplete scan alone makes the layout unknown, not resolved or broken", () => {
  const page = new Map([["index.html", utf8('<img srcset="a.png 2x">')]]);
  const made = importDirectory(page, PARAMETERS);
  const url = `${RENDERER}?cid=${made.root}&hash=${HASH}`;
  const entry = utf8(JSON.stringify({ name: "x", animation_url: url }));
  const about = importDirectory(new Map([["0.json", entry]]), PARAMETERS);
  const { layout } = reportRelease(
    release({
      published: { bundleCid: made.root, metadataCid: about.root },
      providers: [provider("one", from(made.blocks, about.blocks))],
    }),
  );
  assert.deepEqual(layout.findings, [{ code: "scan_incomplete", path: "index.html", cause: null }]);
  assert.equal(layout.status, "unknown");
});

test("a file is read in every way in which it is used", () => {
  const codes = (files: Record<string, string>): string[] => {
    const all = Object.entries(files).map(([name, text]) => [name, utf8(text)] as const);
    const made = importDirectory(new Map(all), PARAMETERS);
    const roots = { bundleCid: made.root, metadataCid: null, renderer: RENDERER, tokens: [] };
    return checkLayout(new VerifiedReader(from(made.blocks)), roots)
      .filter((f) => f.code !== "metadata_absent")
      .map((f) => `${f.code} ${f.path}`);
  };
  const classic = '<script src="a.js"></script>';
  const module = '<script type="module" src="a.js"></script>';
  const code = { "a.js": "import './gone'" };
  // A classic script with a static import is a syntax error, so it loads nothing.
  assert.deepEqual(codes({ ...code, "index.html": classic }), []);
  assert.deepEqual(codes({ ...code, "index.html": classic + module }), [
    "dependency_unresolved gone",
  ]);
  assert.deepEqual(codes({ "a.css": "", "index.html": '<script src="a.css"></script>' }), [
    "scan_incomplete a.css",
  ]);
  const broken = new Map([["index.html", Uint8Array.from([0x3c, 0x70, 0x3e, 0xe9])]]);
  const other = importDirectory(broken, PARAMETERS);
  const roots = { bundleCid: other.root, metadataCid: null, renderer: RENDERER, tokens: [] };
  assert.equal(
    checkLayout(new VerifiedReader(from(other.blocks)), roots)[0]?.code,
    "scan_incomplete",
  );
  // A bare name needs an import map. With one, only a missing target is certain.
  const three = { "index.html": '<script type=module>import * as T from "three"</script>' };
  assert.deepEqual(codes(three), ["dependency_not_portable index.html"]);
  const map = '<script type="importmap">{"imports":{"three":"./three.js","three/":"./"}}</script>';
  const mapped = { "index.html": map + three["index.html"] };
  assert.deepEqual(codes({ ...mapped, "three.js": "" }), ["scan_incomplete index.html"]);
  assert.deepEqual(codes(mapped), ["scan_incomplete index.html", "dependency_unresolved three.js"]);
});

test("checking many tokens reads their directory once", () => {
  const tokens = Array.from({ length: 300 }, (_, i) => ({ tokenId: String(i), tokenHash: HASH }));
  const animation = `${RENDERER}?cid=${bundle.root}&hash=${HASH}`;
  const entry = utf8(JSON.stringify({ name: "x", animation_url: animation }));
  const made = importDirectory(
    new Map(tokens.map((t) => [`${t.tokenId}.json`, entry])),
    PARAMETERS,
  );
  let reads = 0;
  const reader = new VerifiedReader((cid) => {
    if (cid === made.root) reads += 1;
    return from(made.blocks, bundle.blocks)(cid);
  });
  const roots = { bundleCid: bundle.root, metadataCid: made.root, renderer: RENDERER, tokens };
  assert.deepEqual(checkLayout(reader, roots), []);
  assert.equal(reads, 1);
});

test("what may be text is reported as unread, not as a missing file", () => {
  const codes = (js: string, type = "module"): string[] => {
    const page = utf8(`<script type="${type}">${js}</script>`);
    const files = new Map([
      ["index.html", page],
      ["a.js", utf8("")],
    ]);
    const made = importDirectory(files, PARAMETERS);
    const roots = { bundleCid: made.root, metadataCid: null, renderer: RENDERER, tokens: [] };
    return checkLayout(new VerifiedReader(from(made.blocks)), roots)
      .map((f) => f.code)
      .filter((code) => code !== "metadata_absent");
  };
  // Comments and strings before the first slash or template are read exactly.
  assert.deepEqual(codes('throw Error("failed to import " + m + ".")'), []);
  assert.deepEqual(codes('// usage: import { a } from "./gone"\nf()'), []);
  assert.deepEqual(codes('/* import "./gone" */ f("import(\'./gone\')")'), []);
  // Beyond it, the same words may be either.
  assert.deepEqual(codes('a = b / c; // import { a } from "./gone"'), ["scan_incomplete"]);
  assert.deepEqual(codes('t = `${a}`; throw Error("failed to import " + m + ".")'), [
    "scan_incomplete",
  ]);
  assert.deepEqual(codes("a = b / c; import x from 'three'"), ["scan_incomplete"]);
  assert.notDeepEqual(codes("#!/*\nimport './gone' /**/"), []);
  assert.deepEqual(codes("import './gone'; a = b / c"), ["dependency_unresolved"]);
  assert.deepEqual(codes("import x from 'three'; a = b / c"), ["dependency_not_portable"]);
  assert.deepEqual(codes("new SharedWorker('gone')", ""), ["dependency_unresolved"]);
  const note = "x".repeat(200);
  assert.deepEqual(codes(`new Worker(/* ${note} */ 'gone')`, ""), ["dependency_unresolved"]);
  assert.deepEqual(codes(`importScripts(// ${note}\n'gone')`, ""), ["dependency_unresolved"]);
  assert.deepEqual(codes("s = 'a\\\r\n/*'; import './gone' /**/"), ["dependency_unresolved"]);
  // Either sign may begin a comment in a classic script, so nothing after it is certain.
  assert.deepEqual(codes("<!-- '\nimport('./gone')", ""), ["scan_incomplete"]);
  assert.deepEqual(codes("<!-- /*\nimport('./gone') /**/", ""), ["scan_incomplete"]);
  assert.deepEqual(codes("a = b / c; new Worker('https://x.invalid/a.js')", ""), [
    "scan_incomplete",
  ]);
  // The comment may be code, if the slash before it began a regular expression.
  assert.deepEqual(codes("x = /'/; import {} // import('./gone')"), ["scan_incomplete"]);
  const both = "import('./gone'); a = b / c; import('./gone')";
  assert.deepEqual(codes(both, "").sort(), ["dependency_unresolved", "scan_incomplete"]);
  assert.deepEqual(codes(`f("new Worker('gone')", 'importScripts("gone")')`, ""), []);
  // The file name is not all there, or is written in a way that is not read.
  assert.deepEqual(codes("import('./a.js')"), []);
  assert.deepEqual(codes("import('./a.js' + b)"), ["scan_incomplete"]);
  const long = `/*${" ".repeat(3000)}*/`;
  assert.deepEqual(codes(`import ${long} './a.js'`), []);
  assert.deepEqual(codes(`a = b / c; import ${long} './a.js'`), ["scan_incomplete"]);
});

test("a file with a very long string is read", () => {
  const size = 9 * 2 ** 20;
  const plain = "A".repeat(size);
  const escapes = "\\n".repeat(size / 2);
  for (const quote of ['"', "'", "`"]) {
    for (const body of [plain, escapes]) {
      const code = `const image = ${quote}${body}${quote}; import "./b.js";`;
      const { references, complete } = scanFile("a.js", code, "module");
      assert.deepEqual([references.map((r) => r.to), complete], [["./b.js"], true]);
    }
  }
  for (const body of [plain, "\\a".repeat(size / 2)]) {
    const css = `a{content:"${body}"} /* url(old) */ b{background:url(b.png)}`;
    assert.deepEqual(
      scanFile("a.css", css, "style").references.map((r) => r.to),
      ["b.png"],
    );
  }
  // None of these may use stack space for each part either.
  for (const code of [
    `import "${plain}"`,
    `import ${" ".repeat(size)}"./b.js"`,
    `import {${"a,".repeat(size / 2)}} from "./b.js"`,
    `/*${plain}*/ import "./b.js"`,
  ]) {
    assert.equal(scanFile("a.js", code, "module").references.length, 1);
  }
  const url = `a{background:url("data:image/png;base64,${plain}")}`;
  assert.doesNotThrow(() => scanFile("a.css", url, "style"));
});

test("scanning repeated unclosed markup takes bounded time", () => {
  // Each takes milliseconds, and seconds to minutes when its pattern backtracks. Processor time is
  // measured, because the test runner cannot interrupt a scan and other programs do not count.
  for (const [name, part, before = ""] of [
    ["index.html", "<!--"],
    ["index.html", '<img "'],
    ["index.html", "<script>"],
    ["index.html", "<img "],
    ["index.html", "<noscript>"],
    ["index.html", "<!---->"],
    ["index.html", "</script"],
    ["index.html", "<img a='"],
    ["index.html", "<title></title>"],
    ["a.js", "import "],
    ["a.js", "/*\n"],
    ["a.js", `import "a${"#".repeat(1900)}";`],
    ["a.js", "import /*"],
    ["a.js", "import /**/"],
    ["a.css", "url("],
    ["a.css", " ", "a{background:url("],
    ["a.css", " ", "@import url("],
    ["a.css", " ", "@import "],
    ["a.js", " ", "import "],
    ["a.js", " ", "import("],
    ["a.js", " ", "new Worker("],
    ["a.js", " ", "new Worker(new URL("],
    ["a.js", " ", "new URL('a'"],
    ["a.js", " ", "importScripts("],
    ["a.js", " ", "import.meta"],
  ] as const) {
    const page = "<script type=module src=a.js></script><link rel=stylesheet href=a.css>";
    const files = new Map([["index.html", utf8(page)]]);
    files.set(name, utf8(`${before}${part.repeat(2 ** 18 / part.length)}x y)`));
    const made = importDirectory(files, PARAMETERS);
    const roots = { bundleCid: made.root, metadataCid: null, renderer: RENDERER, tokens: [] };
    const start = process.cpuUsage();
    assert.ok(checkLayout(new VerifiedReader(from(made.blocks)), roots).length > 0);
    const { user, system } = process.cpuUsage(start);
    assert.ok(user + system < 3_000_000, `${name}: ${before}${part.slice(0, 20)}`);
  }
});

test("a report names what it covers, and metadata without a token is not called resolved", () => {
  const report = reportRelease(release());
  const published = { bundleCid: bundle.root, metadataCid: metadata.root };
  assert.deepEqual(report.subject, {
    ...published,
    renderer: RENDERER,
    tokens: [{ tokenId: "0", tokenHash: HASH }],
  });
  const none = reportRelease(release({ tokens: [] }));
  assert.equal(none.layout.status, "unknown");
  assert.deepEqual(none.subject.tokens, []);
  const unapproved = reportRelease(release({ approved: { ...approved, metadata: null } }));
  assert.deepEqual(unapproved.integrity.findings, ["metadata_not_approved"]);
  throwsCode(() => assessAvailability([], []), "parameters_invalid");
  const roots = { ...published, metadataCid: null, renderer: RENDERER, tokens: [] };
  assert.deepEqual(
    checkLayout(new VerifiedReader(() => undefined), roots).map((f) => [f.code, f.path]),
    [
      ["entry_unresolved", ""],
      ["metadata_absent", ""],
    ],
  );
});

test("dependencies must resolve inside the bundle", () => {
  const check = (html: string, extra: Record<string, string> = {}): string[] => {
    const files = { "index.html": html, ...extra };
    const made = importDirectory(
      new Map(Object.entries(files).map(([name, text]) => [name, utf8(text)])),
      PARAMETERS,
    );
    const published = { bundleCid: made.root, metadataCid: null };
    const providers = [provider("one", from(made.blocks))];
    return reportRelease(release({ published, providers }))
      .layout.findings.filter((f) => f.code !== "metadata_absent")
      .map((f) => `${f.code} ${f.path}`);
  };
  assert.deepEqual(check("<img src='a%20b.png?v=1'>", { "a b.png": "x" }), []);
  assert.deepEqual(check("<!-- <script src='https://x.invalid/a.js'></script> -->"), []);
  assert.deepEqual(check("<script src=./gone.js></script>"), ["dependency_unresolved gone.js"]);
  assert.deepEqual(check('<script src="https://x.invalid/a.js"></script>'), [
    "dependency_external index.html",
  ]);
  for (const reference of ["/abs.js", "../up.js"]) {
    assert.deepEqual(check(`<script src="${reference}"></script>`), [
      "dependency_not_portable index.html",
    ]);
  }
  assert.deepEqual(check('<script type="module">import * as T from "three";</script>'), [
    "dependency_not_portable index.html",
  ]);
  assert.deepEqual(check('<link href="s/a.css">', { "s/a.css": "x{background:url(b.png)}" }), [
    "dependency_unresolved s/b.png",
  ]);
  for (const html of [
    "<video src='ok.js' poster='gone'></video>",
    '<embed type="x" src="gone">',
    "<object data=gone></object>",
    "<video><track src='gone'></video>",
    "<style>@import 'gone';</style>",
    "<script>new Worker('gone')</script>",
    "<script>importScripts('gone')</script>",
    "<script type=module>new URL('./gone', import.meta.url)</script>",
  ]) {
    assert.deepEqual(check(html, { "ok.js": "" }), ["dependency_unresolved gone"], html);
  }
  const module = (code: string): string[] => check(`<script type=module>${code}</script>`);
  assert.deepEqual(module('export const palette = "warm";'), []);
  assert.deepEqual(module("// import './old.js'\n  /* import './older.js'\n*/ draw()"), []);
  assert.deepEqual(module("draw(); /* unclosed\nimport './gone'"), ["scan_incomplete gone"]);
  for (const code of [
    "import'./gone'",
    "import{a}from'./gone'",
    "import * as a from './gone'",
    "import a, {\n b } from './gone'",
    "import { a /* (note) */ } from './gone'",
    "import { a, // it's\n b } from './gone'",
    "export{a}from'./gone'",
    "import ( './gone' )",
    "const url = 'https://x.invalid'; import('./gone')",
  ]) {
    assert.deepEqual(module(code), ["dependency_unresolved gone"], code);
  }
  assert.deepEqual(module("new URL('./', import.meta.url); new URL('..', import.meta.url)"), []);
  for (const [to, code] of [
    ["https://cdn.invalid/", "dependency_external"],
    ["//cdn.invalid/", "dependency_external"],
    ["/", "dependency_not_portable"],
  ] as const) {
    const [found] = module(`new URL('${to}', import.meta.url)`);
    assert.ok(found?.startsWith(code), to);
  }
  for (const query of ["?v=/", "#/"]) {
    assert.deepEqual(module(`new URL('./gone${query}', import.meta.url)`), [
      "dependency_unresolved gone",
    ]);
  }
  assert.deepEqual(check(`<img alt=it's src="gone">`), ["dependency_unresolved gone"]);
  assert.deepEqual(check(`<img alt="a>b" title = 'c>d' src="gone">`), [
    "dependency_unresolved gone",
  ]);
  // A worker started by a nested script is still resolved against the page.
  const nested = { "js/a.js": 'new Worker("w.js")', "w.js": "" };
  assert.deepEqual(check("<script src='js/a.js'></script>", nested), []);
  assert.deepEqual(check("<img alt='src=gone' data-src=gone src=ok>", { ok: "" }), []);
});

// Last, because replacing `exec` makes every later pattern slower.
test("scanning imports passes over each stretch of code once", () => {
  // Counts characters matched, so that a slow machine cannot change the result.
  const matched = (code: string, use: "script" | "module"): number => {
    let total = 0;
    const exec = Object.getOwnPropertyDescriptor(RegExp.prototype, "exec");
    assert.ok(exec);
    const original = exec.value as (this: RegExp, text: string) => RegExpExecArray | null;
    RegExp.prototype.exec = function (this: RegExp, text: string): RegExpExecArray | null {
      const match = original.call(this, text);
      total += match?.[0].length ?? 0;
      return match;
    };
    try {
      scanFile("a.js", code, use);
    } finally {
      Object.defineProperty(RegExp.prototype, "exec", exec);
    }
    return total;
  };
  for (const part of [
    "export a//",
    "import//",
    "import(//",
    "import a/*",
    "//import\n",
    "import{",
  ]) {
    for (const use of ["script", "module"] as const) {
      // After a slash that may divide, comments are no longer dropped beforehand.
      for (const before of ["x;", "x=1/2;"]) {
        const code = before + part.repeat(2000);
        assert.ok(matched(code, use) <= 4 * code.length, `${use} ${before}${part}`);
      }
    }
  }
});

test("an approved metadata root cannot silently disappear before token checks", () => {
  const report = reportRelease(
    release({
      published: { bundleCid: bundle.root, metadataCid: null },
      tokens: [],
    }),
  );
  assert.deepEqual(report.integrity, { status: "mismatch", findings: ["metadata_cid_missing"] });
});
