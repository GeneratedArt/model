import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { structuredDigest } from "@generatedart/contracts";
import { ACTORS, ARTIST, seededRandom, ZERO_ADDRESS } from "@generatedart/bench-contracts";
import {
  checkpointOf,
  chunks,
  createIndex,
  CurrentIndexer,
  type CurrentSource,
  decodeLog,
  deserialize,
  eventKey,
  FINALITY_POLICY,
  type FinalityEvidence,
  type HashRead,
  IndexError,
  type IndexErrorCode,
  type IndexState,
  ingest,
  type Range,
  type RawLog,
  rebuildCache,
  reportDrift,
  resolveTokenHash,
  serialize,
  stateDigest,
  supplyOf,
  tokenKey,
  tokenReceipt,
} from "../src/index.ts";
import {
  A,
  B,
  type BlockPlan,
  build,
  type Chain,
  FACTORY,
  ops,
  PROJECT,
  quiet,
  randomPlan,
  range,
  START,
} from "./chain.ts";

const empty = (chainId = 8453): IndexState =>
  createIndex({ chainId, factory: FACTORY, startBlock: START });
const headOf = (chain: Chain): number => START + chain.headers.length - 1;
const replay = (chain: Chain): IndexState =>
  ingest(empty(chain.headers[0]?.chainId), range(chain, START, headOf(chain)));
const throwsCode = (run: () => unknown, code: IndexErrorCode): void => {
  assert.throws(run, (e) => e instanceof IndexError && e.code === code);
};
const owner = (state: IndexState, id: number): string | undefined =>
  state.tokens.get(tokenKey(PROJECT, String(id)))?.owner;
const finality = (state: IndexState, over: Partial<FinalityEvidence> = {}): FinalityEvidence => {
  const head = checkpointOf(state);
  assert.ok(head);
  return { policy: FINALITY_POLICY, chainId: state.chainId, tag: "finalized", ...head, ...over };
};

/** Project in 100, mints in 101 and 102, transfer of token 0 in 103, then quiet blocks. */
const plan = (...tail: BlockPlan[]): BlockPlan[] => [
  { ops: [], salt: "a" },
  { ops: [ops.mint(A)], salt: "a" },
  { ops: [ops.mint(A)], salt: "a" },
  { ops: [ops.move(A, B, 0n)], salt: "a" },
  ...tail,
];
const base = build(plan(...quiet(7)));

test("a clean replay matches the contract model", () => {
  const state = replay(base);
  assert.equal(supplyOf(state, PROJECT), 2);
  assert.deepEqual([owner(state, 0), owner(state, 1)], [B, A]);
  for (const [id, hash] of base.model.hashes) {
    assert.equal(state.tokens.get(tokenKey(PROJECT, id.toString()))?.tokenHash, hash);
  }
});

test("duplicate, overlapping and out-of-order logs cannot change supply", () => {
  const clean = replay(base);
  const full = range(base, START, 110);
  const noisy = { ...full, logs: [...full.logs, ...full.logs].reverse() };
  assert.equal(stateDigest(ingest(empty(), noisy)), stateDigest(clean));
  const again = ingest(ingest(clean, full), range(base, 102, 110));
  assert.equal(stateDigest(again), stateDigest(clean));
  assert.equal(supplyOf(again, PROJECT), 2);
});

test("a two-block reorganisation removes orphaned mints and transfers", () => {
  const old = build(plan().slice(0, 4));
  const fork = build([...plan().slice(0, 2), { ops: [ops.mint(B)], salt: "b" }, ...quiet(3, "b")]);
  const before = replay(old);
  assert.deepEqual([owner(before, 0), owner(before, 1)], [B, A]);
  const after = ingest(before, range(fork, 102, 105));
  assert.deepEqual([owner(after, 0), owner(after, 1)], [A, B]);
  assert.equal(stateDigest(after), stateDigest(replay(fork)));
  assert.equal(stateDigest(before), stateDigest(replay(old)), "the input state is unchanged");
  throwsCode(() => ingest(before, range(fork, 103, 105)), "ancestor_unknown");
  throwsCode(() => ingest(before, range(fork, 102, 105), 102), "finality_violation");
  assert.equal(supplyOf(ingest(before, range(fork, 102, 105), 101), PROJECT), 2);
  // Once declared, finality holds without being repeated, also across a restart.
  const settled = ingest(before, range(old, 103, 103), 102);
  for (const state of [settled, deserialize(serialize(settled))]) {
    throwsCode(() => ingest(state, range(fork, 102, 105)), "finality_violation");
    throwsCode(() => ingest(state, range(fork, 102, 105), 5), "finality_violation");
  }
  assert.equal(stateDigest(settled), stateDigest(before));
  for (const height of [NaN, 1.5, -2, Infinity]) {
    throwsCode(() => ingest(before, range(old, 103, 103), height), "range_invalid");
  }
});

test("random overlaps, repeats, shuffles, failures and reorganisations equal a clean replay", () => {
  let reorganisations = 0;
  let refusals = 0;
  for (let seed = 1; seed <= 150; seed++) {
    const random = seededRandom(seed);
    const int = (n: number): number => Math.floor(random() * n);
    let current = randomPlan(seed, 12, "a");
    let chain = build(current);
    let state = empty();
    for (let step = 0; step < 12; step++) {
      if (random() < 0.4) {
        const keep = 1 + int(current.length - 1);
        const added = randomPlan(seed * 100 + step, 1 + int(6), `s${step}`);
        current = [...current.slice(0, keep), ...added];
        chain = build(current);
        reorganisations += 1;
      }
      const from = START + int(Math.min(state.blocks.length, current.length - 1) + 1);
      const to = from + int(headOf(chain) - from + 1);
      const read = range(chain, from, to);
      const logs = [...read.logs, ...read.logs.filter(() => random() < 0.5)];
      logs.sort(() => random() - 0.5);
      const before = stateDigest(state);
      try {
        state = ingest(state, { ...read, logs });
      } catch (error) {
        // The read began above the shared ancestor. The caller has to step back.
        assert.ok(error instanceof IndexError && error.code === "ancestor_unknown");
        assert.equal(stateDigest(state), before);
        refusals += 1;
      }
    }
    state = ingest(state, range(chain, START, headOf(chain)));
    // A longer old branch can only remain when the new head is on it, which never happens here.
    assert.equal(stateDigest(state), stateDigest(replay(chain)), `seed ${seed}`);
    assert.equal(BigInt(supplyOf(state, PROJECT)), chain.model.totalMinted);
    for (const [id, who] of chain.model.owners) assert.equal(owner(state, Number(id)), who);
    for (const who of [...ACTORS, ARTIST]) {
      const held = [...state.tokens.values()].filter((t) => t.owner === who).length;
      assert.equal(BigInt(held), chain.model.balanceOf(who));
    }
  }
  assert.ok(reorganisations > 100 && refusals > 10);
});

test("missing logs and a changed log set are errors, and leave the state alone", () => {
  const full = range(base, START, 110);
  const drop = (n: number): Range => ({ ...full, logs: full.logs.filter((_, i) => i !== n) });
  // Without token 0's mint, token 1's mint is out of sequence.
  throwsCode(() => ingest(empty(), drop(1)), "history_inconsistent");
  // Token 1 is minted although token 0 never was, and nothing else mentions token 0.
  throwsCode(
    () => ingest(empty(), { ...full, logs: full.logs.filter((_, i) => ![1, 2, 5].includes(i)) }),
    "history_inconsistent",
  );
  // The token leaves someone who does not own it: the transfer that gave it to them is missing.
  const back = build(plan({ ops: [ops.move(B, A, 0n)], salt: "a" }));
  const moves = range(back, START, headOf(back));
  throwsCode(
    () => ingest(empty(), { ...moves, logs: moves.logs.filter((_, i) => i !== 5) }),
    "history_inconsistent",
  );
  const moved = full.logs[1];
  assert.ok(moved);
  // An address topic with anything in its upper twelve bytes is not an address.
  const dirty = moved.topics.map((t, i) => (i === 2 ? t.replace("0x0", "0x1") : t));
  throwsCode(() => decodeLog({ ...moved, topics: dirty }), "log_malformed");
  const remint = { ...full, logs: [...full.logs, { ...moved, logIndex: 50 }] };
  throwsCode(() => ingest(empty(), remint), "history_inconsistent");
  const [created] = full.logs;
  assert.ok(created);
  const recreated = { ...full, logs: [...full.logs, { ...created, logIndex: 50 }] };
  throwsCode(() => ingest(empty(), recreated), "history_inconsistent");
  const minted = full.logs[2];
  assert.ok(minted);
  const twice = { ...full, logs: [...full.logs, { ...minted, logIndex: 50 }] };
  throwsCode(() => ingest(empty(), twice), "history_inconsistent");
  const state = ingest(empty(), drop(5));
  throwsCode(() => ingest(state, full), "log_set_changed");
  assert.equal(owner(state, 0), A);
});

test("an interrupted backfill resumes from its own checkpoint", () => {
  const first = ingest(empty(), range(base, START, 102));
  const stored = serialize(first);
  const failing = range(base, 103, 110);
  throwsCode(
    () => ingest(first, { ...failing, logs: [...failing.logs, ...range(base, 101, 101).logs] }),
    "log_outside_range",
  );
  const resumed = deserialize(stored);
  assert.deepEqual(checkpointOf(resumed), checkpointOf(first));
  const done = ingest(resumed, range(base, 101, 110));
  assert.equal(stateDigest(done), stateDigest(replay(base)));
});

test("a torn or edited snapshot is refused", () => {
  const stored = serialize(replay(base));
  throwsCode(() => deserialize(stored.slice(0, -10)), "checkpoint_corrupt");
  throwsCode(
    () => deserialize(stored.replace('"startBlock":100', '"startBlock":99')),
    "checkpoint_corrupt",
  );
  throwsCode(() => deserialize("null"), "checkpoint_corrupt");
  // A snapshot from before finality was stored.
  const { body } = JSON.parse(stored) as { body: { finalized?: number } };
  delete body.finalized;
  const old = JSON.stringify({ body, digest: structuredDigest("index-snapshot/v1", body) });
  throwsCode(() => deserialize(old), "checkpoint_corrupt");
});

test("ranges must be contiguous, linked and connected to the checkpoint", () => {
  const read = range(base, 103, 110);
  throwsCode(() => ingest(empty(), read), "range_gap");
  throwsCode(() => ingest(empty(), range(base, 1, 2)), "range_invalid");
  const [genesis] = base.headers;
  assert.ok(genesis);
  const early = { chainId: 8453, blocks: [{ ...genesis, number: START - 1 }], logs: [] };
  throwsCode(() => ingest(empty(), early), "range_invalid");
  for (const startBlock of [-1, 1.5]) {
    const config = { chainId: 8453, factory: FACTORY, startBlock };
    throwsCode(() => createIndex(config), "range_invalid");
  }
  const full = range(base, START, 110);
  const skip = full.blocks.filter((b) => b.number !== 104);
  throwsCode(() => ingest(empty(), { ...full, blocks: skip }), "range_invalid");
  const unlinked = full.blocks.map((b) => (b.number === 104 ? { ...b, parentHash: "0x" } : b));
  throwsCode(() => ingest(empty(), { ...full, blocks: unlinked }), "range_unlinked");
});

test("results do not depend on where 2000-block chunks fall", () => {
  assert.deepEqual(chunks(100, 4100), [
    [100, 2099],
    [2100, 4099],
    [4100, 4100],
  ]);
  assert.deepEqual(chunks(5, 4), []);
  const at = new Map([
    [1999, ops.mint(A)],
    [2000, ops.move(A, B, 0n)],
    [3999, ops.mint(B)],
    [4000, ops.move(B, A, 1n)],
  ]);
  const long = build(
    Array.from({ length: 4001 }, (_, i) => {
      const op = at.get(i);
      return { ops: op === undefined ? [] : [op], salt: "a" };
    }),
  );
  const digests = [2000, 1999, 5000].map((size) => {
    let state = empty();
    for (const [from, to] of chunks(START, headOf(long), size)) {
      state = ingest(state, range(long, from, to));
    }
    assert.deepEqual([owner(state, 0), owner(state, 1), supplyOf(state, PROJECT)], [B, A, 2]);
    return stateDigest(state);
  });
  assert.equal(new Set(digests).size, 1);
});

test("Base and Base Sepolia are separate namespaces", () => {
  const sepolia = build(plan(), 84532);
  const keys = new Set([...base.logs, ...sepolia.logs].map(eventKey));
  assert.equal(keys.size, base.logs.length + sepolia.logs.length);
  throwsCode(() => ingest(empty(8453), range(sepolia, 100, 103)), "chain_mismatch");
  const mixed = { ...range(base, 100, 103), logs: sepolia.logs };
  throwsCode(() => ingest(empty(), mixed), "chain_mismatch");
  // The label of the range and the labels of its blocks are both checked, logs or no logs.
  const quietRange = { ...range(base, 100, 103), logs: [] };
  throwsCode(() => ingest(empty(), { ...quietRange, chainId: 84532 }), "chain_mismatch");
  const { blocks } = range(sepolia, 100, 103);
  throwsCode(() => ingest(empty(), { ...quietRange, blocks }), "chain_mismatch");
  assert.notEqual(stateDigest(replay(sepolia)), stateDigest(replay(build(plan()))));
  const state = replay(base);
  throwsCode(
    () => tokenReceipt(state, [finality(state, { chainId: 84532 })], PROJECT, "0"),
    "chain_mismatch",
  );
  for (const chainId of [0, 1, 31337]) throwsCode(() => empty(chainId), "chain_unsupported");
});

test("placeholder factory addresses are refused", () => {
  const create = (factory: string | null) => () =>
    createIndex({ chainId: 8453, factory, startBlock: 1 });
  throwsCode(create(null), "address_placeholder");
  throwsCode(create(ZERO_ADDRESS), "address_placeholder");
  throwsCode(create("0x1234"), "address_invalid");
});

test("a receipt is final only with matching finality evidence for mint and owner", () => {
  const state = replay(base);
  const receipt = (...evidence: FinalityEvidence[]) => tokenReceipt(state, evidence, PROJECT, "0");
  const none = receipt();
  assert.equal(none?.final, false);
  assert.deepEqual(none.blockers, ["mint_not_final", "ownership_not_final"]);
  assert.equal(none.mint, "provisional");
  assert.equal(receipt(finality(state))?.final, true);
  assert.equal(receipt(finality(state, { tag: "safe" }))?.ownership, "safe");
  assert.equal(receipt(finality(state, { tag: "safe" }))?.final, false);
  const hash = base.headers.find((h) => h.number === 102)?.hash ?? "";
  const early = receipt(finality(state, { number: 102, hash }));
  assert.deepEqual([early?.mint, early?.ownership], ["finalized", "provisional"]);
  assert.deepEqual(early?.blockers, ["ownership_not_final"]);
  throwsCode(() => receipt(finality(state, { hash })), "finality_violation");
  throwsCode(() => receipt(finality(state, { policy: "12-confirmations" })), "finality_violation");
  assert.equal(receipt(finality(state, { number: 999 }))?.final, false);
  assert.equal(tokenReceipt(state, [], PROJECT, "7"), null);
});

test("a token hash comes from evidence or stays unresolved", () => {
  const minted = base.logs[2]?.topics[0];
  const full = range(base, START, 110);
  const blind = ingest(empty(), { ...full, logs: full.logs.filter((l) => l.topics[0] !== minted) });
  const hash = base.model.hashes.get(0n) ?? "";
  const blockHash = base.headers.at(-1)?.hash ?? "";
  const read: HashRead = { chainId: 8453, contract: PROJECT, tokenId: "0", blockHash, value: hash };
  const reason = (...reads: HashRead[]): string => {
    const result = resolveTokenHash(blind, PROJECT, "0", reads);
    return result.status === "unresolved" ? result.reason : result.status;
  };
  assert.equal(reason(), "no_evidence");
  assert.equal(reason({ ...read, value: null }), "read_failed");
  for (const value of ["0x", `0x${"0".repeat(64)}`])
    assert.equal(reason({ ...read, value }), "read_invalid");
  assert.equal(reason({ ...read, blockHash: "0x01" }), "read_orphaned");
  // Canonical, but before the token existed.
  const beforeMint = base.headers[0]?.hash ?? "";
  assert.equal(reason({ ...read, blockHash: beforeMint }), "read_orphaned");
  assert.equal(reason({ ...read, chainId: 84532 }), "no_evidence");
  assert.equal(reason(read, { ...read, value: null }), "resolved");
  assert.equal(tokenReceipt(blind, [finality(blind)], PROJECT, "0")?.final, false);

  const state = replay(base);
  const other = `0x${"cd".repeat(32)}`;
  assert.equal(
    resolveTokenHash(state, PROJECT, "0", [{ ...read, value: other }]).status,
    "conflicting",
  );
  const failed = resolveTokenHash(state, PROJECT, "0", [{ ...read, value: null }]);
  assert.deepEqual(failed, { status: "resolved", tokenHash: hash, from: ["minted_event"] });
});

test("the cache is rebuilt from events, and unresolved hashes are kept apart", () => {
  const state = replay(base);
  const { rows, unresolved } = rebuildCache(state);
  assert.deepEqual(unresolved, []);
  assert.deepEqual(reportDrift(state, rows), []);
  assert.deepEqual(rows.projects, [
    { slug: "synthetic", contract_address: PROJECT, minted_count: 2 },
  ]);
  const damaged = structuredClone(rows);
  const [first, second] = damaged.editions;
  const [project] = damaged.projects;
  assert.ok(first && second && project);
  first.owner_address = A;
  first.token_hash = "0x";
  second.id = `${PROJECT}:9`;
  project.minted_count = 5;
  assert.deepEqual(
    reportDrift(state, damaged).map((d) => `${d.subject.split(":").at(-1)} ${d.code}`),
    [
      "0 owner_differs",
      "0 token_hash_placeholder",
      "1 edition_missing",
      "9 edition_not_on_chain",
      "synthetic minted_count_differs",
    ],
  );
  const [row] = rows.editions;
  assert.ok(row);
  const twin = { ...row, id: row.id.toUpperCase(), owner_address: A, token_id: 999 };
  assert.deepEqual(
    reportDrift(state, { ...rows, editions: [...rows.editions, twin] }).map((d) => d.code),
    ["edition_duplicated", "owner_differs", "token_id_differs"],
  );
  const louder = rows.projects.map((p) => ({
    ...p,
    contract_address: p.contract_address.toUpperCase(),
  }));
  assert.deepEqual(reportDrift(state, { ...rows, projects: louder }), []);
  const mixedCase = {
    ...row,
    id: row.id.toUpperCase(),
    owner_address: row.owner_address.toUpperCase(),
  };
  assert.deepEqual(reportDrift(state, { ...rows, editions: [mixedCase, rows.editions[1]!] }), []);
  const draft = { slug: "draft", contract_address: null, minted_count: 0 };
  const claimed = { ...draft, slug: "claimed", contract_address: B };
  const extra = { ...rows, projects: [...rows.projects, draft, claimed] };
  assert.deepEqual(
    reportDrift(state, extra).map((d) => d.code),
    ["project_not_on_chain"],
  );
});

test("logs that only look right are ignored, and malformed ones stop the index", () => {
  const full = range(base, START, 110);
  const [created, transfer] = full.logs;
  assert.ok(created && transfer);
  const at = (over: Partial<RawLog>): Range => ({
    ...full,
    logs: [...full.logs, { ...transfer, logIndex: 50, ...over }],
  });
  const clean = replay(base);
  const digestOf = (r: Range): string => stateDigest(ingest(empty(), r));
  assert.equal(digestOf(at({ address: A })), stateDigest(clean));
  assert.equal(digestOf(at({ topics: [`0x${"11".repeat(32)}`] })), stateDigest(clean));
  const fake = { ...created, address: A, logIndex: 50 };
  assert.equal(digestOf({ ...full, logs: [...full.logs, fake] }), stateDigest(clean));
  throwsCode(() => ingest(empty(), at({ topics: transfer.topics.slice(0, 2) })), "log_malformed");
  throwsCode(
    () => ingest(empty(), at({ logIndex: transfer.logIndex, data: "0x01" })),
    "log_conflict",
  );
  // A different transaction cannot claim a log position that is already taken.
  throwsCode(
    () => ingest(empty(), at({ logIndex: transfer.logIndex, txHash: `0x${"9".repeat(64)}` })),
    "log_conflict",
  );
  const shouting = full.logs.map((l) => ({
    ...l,
    address: l.address.replace("fac", "FAC").replace("c0de", "C0DE"),
  }));
  assert.equal(digestOf({ ...full, logs: shouting }), stateDigest(clean));
  const [, project = "", artist = ""] = created.topics;
  const upper = { ...created, topics: [created.topics[0] ?? "", project, artist.toUpperCase()] };
  throwsCode(() => decodeLog(upper), "log_malformed");
  throwsCode(() => decodeLog({ ...created, data: created.data.slice(0, 130) }), "log_malformed");
});

interface Exercise {
  observations: {
    check: string;
    minted_count?: number;
    editionRows?: number;
    editions?: object[];
  }[];
}

test("the model of the current indexer agrees with the recorded run of the real one", () => {
  const file = "../../../research/product-map/fixtures/evidence/indexer.json";
  const recorded = JSON.parse(
    fs.readFileSync(path.join(import.meta.dirname, file), "utf8"),
  ) as Exercise;
  const hash = `0x${"cd".repeat(32)}`;
  const source = (over: Partial<CurrentSource> = {}): CurrentSource => ({
    head: 110,
    logs: base.logs,
    read: () => hash,
    ...over,
  });
  const failing = source({ read: () => null });
  const fresh = (): CurrentIndexer => new CurrentIndexer(FACTORY, ["synthetic"]);
  const compare = (check: RegExp, { cache }: CurrentIndexer): void => {
    const found = recorded.observations.find((o) => check.test(o.check));
    assert.ok(found, String(check));
    assert.equal(cache.projects[0]?.minted_count, found.minted_count, found.check);
    const rows = cache.editions.map(({ token_id, owner_address, token_hash }) => ({
      token_id,
      owner_address,
      token_hash,
    }));
    assert.deepEqual(rows, found.editions, found.check);
  };

  const indexer = fresh();
  indexer.backfill(source(), 90, 110);
  compare(/^clean backfill/, indexer);
  indexer.backfill(source(), 90, 110);
  compare(/^same range replayed/, indexer);
  indexer.backfill(source(), 102, 110);
  compare(/^overlapping range/, indexer);

  const overwritten = fresh();
  overwritten.backfill(source(), 90, 110);
  overwritten.backfill(failing, 90, 110);
  compare(/overwrites a good token hash/, overwritten);

  const fork = build([...plan().slice(0, 2), { ops: [ops.mint(B)], salt: "b" }, ...quiet(4, "b")]);
  const forked = fresh();
  forked.backfill(source({ head: 104 }), 90, 104);
  forked.tick(source({ head: 106, logs: fork.logs }));
  compare(/^two-block reorg/, forked);

  const interrupted = fresh();
  interrupted.watermark = 99;
  const failSecond = (from: number): void => {
    if (from >= 2100) throw new Error("synthetic range failure");
  };
  assert.throws(() => {
    interrupted.tick(source({ head: 5000, onChunk: failSecond }));
  });
  interrupted.tick(source({ head: 5000 }));
  compare(/^second 2000-block chunk fails/, interrupted);

  // The same histories, seen by the replay index.
  const codes = (state: IndexState, { cache }: CurrentIndexer): string[] =>
    reportDrift(state, cache).map((d) => d.code);
  assert.deepEqual(codes(replay(fork), forked), [
    "owner_differs",
    "token_hash_differs",
    "owner_differs",
    "token_hash_differs",
  ]);
  assert.ok(codes(replay(base), indexer).includes("minted_count_differs"));
  assert.ok(codes(replay(base), overwritten).includes("token_hash_placeholder"));
});
