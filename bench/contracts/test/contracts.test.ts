import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
  type AbiEntry,
  abiEncode,
  ACTORS,
  ARTIST,
  buildVectors,
  checkInterfaces,
  etherToWei,
  eventTopic,
  keccak256,
  ProjectModel,
  royaltyAmount,
  seededRandom,
  selector,
  splitBalance,
  toHex,
  tokenHash,
  tokenUri,
  traceOperations,
  ZERO_ADDRESS,
} from "../src/index.ts";

const root = path.join(import.meta.dirname, "..");
const readJson = (file: string): unknown =>
  JSON.parse(fs.readFileSync(path.join(root, file), "utf8")) as unknown;
const digest = (bytes: string | Buffer): string => createHash("sha256").update(bytes).digest("hex");

const config = { bundleCid: "b", artist: ARTIST, editionSize: 3n, price: 5n, deployBlock: 1n };
const [alice = "", bob = ""] = ACTORS;

test("keccak matches published values and differs from SHA3-256", () => {
  assert.equal(keccak256(""), "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470");
  assert.equal(
    keccak256("abc"),
    "0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45",
  );
  assert.equal(
    eventTopic("Transfer(address,address,uint256)"),
    "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
  );
  assert.equal(selector("transfer(address,uint256)"), "0xa9059cbb");
  assert.notEqual(keccak256(""), `0x${createHash("sha3-256").update("").digest("hex")}`);
});

test("abi.encode places dynamic data behind an offset", () => {
  const words = toHex(abiEncode(["string", "address", "uint256"], ["ab", ARTIST, 7n]))
    .slice(2)
    .match(/.{64}/g);
  assert.deepEqual(words, [
    "60".padStart(64, "0"),
    ARTIST.slice(2).padStart(64, "0"),
    "7".padStart(64, "0"),
    "2".padStart(64, "0"),
    "6162".padEnd(64, "0"),
  ]);
  assert.throws(() => abiEncode(["uint256"], [1n << 256n]), RangeError);
  assert.throws(() => abiEncode(["uint256"], [-1n]), RangeError);
  assert.throws(() => abiEncode(["address"], ["0x12"]), TypeError);
  assert.throws(() => abiEncode(["uint256"], []), /counts differ/);
});

/** Made up: complete for the other interfaces, and without approvals or safe transfers. */
const PARTIAL: AbiEntry[] = (
  [
    ["supportsInterface", "bytes4", "bool"],
    ["balanceOf", "address", "uint256"],
    ["ownerOf", "uint256", "address"],
    ["transferFrom", "address,address,uint256", ""],
    ["name", "", "string"],
    ["symbol", "", "string"],
    ["tokenURI", "uint256", "string"],
    ["royaltyInfo", "uint256,uint256", "address,uint256"],
  ] as const
).map(([name, inputs, outputs]) => {
  const list = (types: string) => types.split(",").flatMap((type) => (type === "" ? [] : { type }));
  return { type: "function", name, inputs: list(inputs), outputs: list(outputs) };
});

test("declared ERC-721 support does not make an incomplete ABI conform", () => {
  const declared = new Map([["0x80ac58cd", true]]);
  const reports = checkInterfaces(PARTIAL, declared);
  const erc721 = reports.find((r) => r.interface === "ERC-721");
  assert.equal(erc721?.declaredBySupportsInterface, true);
  assert.equal(erc721.verdict, "incomplete");
  assert.deepEqual(erc721.missingFunctions, [
    "safeTransferFrom(address,address,uint256,bytes)",
    "safeTransferFrom(address,address,uint256)",
    "approve(address,uint256)",
    "setApprovalForAll(address,bool)",
    "getApproved(uint256)",
    "isApprovedForAll(address,address)",
  ]);
  assert.equal(erc721.missingEvents.length, 3);
  for (const name of ["ERC-165", "ERC-721 metadata", "ERC-2981"]) {
    const report = reports.find((r) => r.interface === name);
    assert.equal(report?.verdict, "abi_shape_only");
    assert.equal(report.declaredBySupportsInterface, "not_probed");
  }
});

test("split rounds artist and gallery down and leaves the residue with the platform", () => {
  const cases: [bigint, boolean, bigint, bigint, bigint][] = [
    [1n, false, 0n, 0n, 1n],
    [1n, true, 0n, 0n, 1n],
    [9_999n, false, 8_499n, 0n, 1_500n],
    [9_999n, true, 8_499n, 499n, 1_001n],
    [10_000n, false, 8_500n, 0n, 1_500n],
    [10_000n, true, 8_500n, 500n, 1_000n],
  ];
  for (const [balance, hasGallery, artist, gallery, platform] of cases) {
    assert.deepEqual(splitBalance(balance, hasGallery), { artist, gallery, platform });
  }
  assert.equal(splitBalance(0n, true), "NothingToRelease");
  assert.throws(() => splitBalance(-1n, true), RangeError);
});

test("splitting a balance in parts can pay the artist less than splitting it once", () => {
  const whole = splitBalance(20n, false);
  const part = splitBalance(1n, false);
  assert.ok(whole !== "NothingToRelease" && part !== "NothingToRelease");
  assert.equal(whole.artist, 17n);
  assert.equal(part.artist * 20n, 0n);
});

test("royalty signalling is exact and reports overflow", () => {
  assert.equal(royaltyAmount(10_001n, 750n), 750n);
  assert.equal(royaltyAmount((1n << 256n) - 1n, 2n), "Overflow");
});

test("ether text converts to wei without floating point", () => {
  assert.equal(etherToWei("0.0000001"), 100_000_000_000n);
  assert.equal(etherToWei("123456789.000000000000000001"), 123456789000000000000000001n);
  for (const text of ["1e-7", "", ".5", "-1", "1.0000000000000000001", " 1"]) {
    assert.throws(() => etherToWei(text), RangeError);
  }
});

test("every input of the token hash matters", () => {
  const seed = keccak256("seed");
  const hashes = [
    tokenHash(seed, 0n, alice, 1n),
    tokenHash(seed, 1n, alice, 1n),
    tokenHash(seed, 0n, bob, 1n),
    tokenHash(seed, 0n, alice, 2n),
    tokenHash(keccak256("other"), 0n, alice, 1n),
  ];
  assert.equal(new Set(hashes).size, hashes.length);
});

test("failed operations change nothing", () => {
  const model = new ProjectModel(config);
  const mint = { kind: "mint", sender: alice, value: 5n, prevrandao: 9n } as const;
  assert.equal(model.apply(mint), null);
  const transfer = { kind: "transfer", sender: alice, from: alice, to: bob, tokenId: 0n } as const;
  assert.equal(model.apply({ ...mint, value: 6n }), "WrongPrice()");
  assert.equal(model.apply({ ...transfer, from: bob }), "NotOwner()");
  assert.equal(model.apply({ ...transfer, sender: bob, from: bob }), "NotOwner()");
  assert.equal(model.apply({ ...transfer, to: ZERO_ADDRESS }), "InvalidRecipient()");
  assert.deepEqual([model.totalMinted, model.proceeds, model.balanceOf(alice)], [1n, 5n, 1n]);
});

test("a transfer keeps the token hash and total supply", () => {
  const model = new ProjectModel(config);
  model.apply({ kind: "mint", sender: alice, value: 5n, prevrandao: 9n });
  const hash = model.hashes.get(0n);
  model.apply({ kind: "transfer", sender: alice, from: alice, to: bob, tokenId: 0n });
  assert.equal(model.hashes.get(0n), hash);
  assert.deepEqual([model.balanceOf(alice), model.balanceOf(bob), model.totalMinted], [0n, 1n, 1n]);
});

test("metadata CID replaces the bundle CID once", () => {
  const model = new ProjectModel(config);
  model.apply({ kind: "mint", sender: alice, value: 5n, prevrandao: 9n });
  assert.equal(model.tokenUri(0n), "ipfs://b/0.json");
  const set = (cid: string) => model.apply({ kind: "setMetadata", sender: ARTIST, cid });
  assert.equal(set("m"), null);
  assert.equal(set("n"), "AlreadyFinalized()");
  assert.equal(model.tokenUri(0n), tokenUri("b", "m", 0n));
  assert.throws(() => model.tokenUri(1n), /NONEXISTENT/);
});

test("the replayed trace reaches every custom error and every success", () => {
  const trace = traceOperations(20261224, 160, 1_000n);
  const model = new ProjectModel({ ...config, editionSize: 7n, price: 1_000n });
  const seen = new Set(trace.map((op) => model.apply(op) ?? `ok:${op.kind}`));
  assert.deepEqual([...seen].sort(), [
    "AlreadyFinalized()",
    "InvalidRecipient()",
    "NotArtist()",
    "NotOwner()",
    "SoldOut()",
    "WrongPrice()",
    "ok:mint",
    "ok:setMetadata",
    "ok:transfer",
  ]);
});

test("generated state always satisfies the supply and proceeds invariants", () => {
  for (let seed = 0; seed < 200; seed++) {
    const model = new ProjectModel({ ...config, editionSize: BigInt(seed % 5), price: 1n });
    for (const op of traceOperations(seed, 60, 1n)) {
      model.apply(op);
      const held = [...ACTORS, ARTIST].reduce((sum, a) => sum + model.balanceOf(a), 0n);
      assert.equal(held, model.totalMinted);
      assert.equal(model.proceeds, model.totalMinted);
      assert.ok(model.totalMinted <= model.config.editionSize);
      assert.equal(model.hashes.size, model.owners.size);
    }
  }
  assert.notEqual(seededRandom(1)(), seededRandom(2)());
});

interface Receipt {
  outcome: string;
  suite: Record<string, string>;
  vectorsSha256: string;
  tests: { status: string }[];
  results: { file: string; original: string; caughtBy: string[] }[];
}

test("execution receipts describe the committed suite and vectors", () => {
  const receipt = readJson("fixtures/evidence/foundry.json") as Receipt;
  const directory = path.join(root, "foundry/test");
  const suite = Object.fromEntries(
    fs
      .readdirSync(directory)
      .sort()
      .map((f) => [f, digest(fs.readFileSync(path.join(directory, f)))]),
  );
  assert.deepEqual(receipt.suite, suite);
  assert.equal(receipt.vectorsSha256, digest(JSON.stringify(buildVectors())));
  assert.equal(receipt.outcome, "pass");
  assert.ok(receipt.tests.length > 0 && receipt.tests.every((t) => t.status === "Success"));
  const mutants = readJson("fixtures/evidence/mutants.json") as Receipt;
  assert.deepEqual(mutants.suite, suite);
  assert.equal(mutants.outcome, "all_caught");
  assert.ok(mutants.results.length > 0 && mutants.results.every((r) => r.caughtBy.length > 0));
});
