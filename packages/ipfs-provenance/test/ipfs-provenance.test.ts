import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
  approve,
  type ApprovedRelease,
  type Blocks,
  buildManifest,
  cidFor,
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
  const zip = writeZip([a]);
  throwsCode(() => readZip(zip.subarray(0, -1)), "zip_malformed");
  throwsCode(() => readZip(zip, { maxEntries: 1, maxTotalBytes: 5 }), "limit_exceeded");
});

// A synthetic release. `HASH` stands in for the value the Minted event would carry.
const PARAMETERS = PROFILES["legacy-v1"];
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
      animation_url: `https://render.invalid/?cid=${bundle.root}&hash=${HASH}`,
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

test("the pinned release script's output, one ZIP used for both CIDs, fails", () => {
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
    animation_url: `https://render.invalid/?cid=${cid}&hash=${hash}`,
  });
  assert.deepEqual(withMetadata(metadataEntry()), []);
  assert.deepEqual(withMetadata({ ...metadataEntry(), name: "1.json" }), ["metadata_unresolved"]);
  assert.deepEqual(withMetadata({ name: "0.json", bytes: utf8("[]") }), ["metadata_malformed"]);
  assert.deepEqual(withMetadata(metadataEntry(url(metadata.root, HASH))), [
    "metadata_wrong_release",
  ]);
  assert.deepEqual(withMetadata(metadataEntry(url(bundle.root, "0x00"))), ["metadata_wrong_token"]);
  assert.deepEqual(withMetadata(metadataEntry({ animation_url: null })), ["metadata_unbound"]);
  const gone = metadataEntry({ image: `ipfs://${bundle.root}/gone.png` });
  assert.deepEqual(withMetadata(gone), ["metadata_reference_unresolved"]);
  assert.deepEqual(codes(release({ tokens: [{ tokenId: "0", tokenHash: null }] })), [
    "metadata_unbound",
  ]);
  assert.deepEqual(codes(release({ published: { bundleCid: bundle.root, metadataCid: null } })), [
    "metadata_absent",
  ]);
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
});
