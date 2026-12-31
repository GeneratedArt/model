import { canonicalize, sha256, structuredDigest } from "@generatedart/contracts";
import { ZERO_ADDRESS } from "@generatedart/bench-contracts";
import { IndexError } from "./errors.ts";
import {
  type BlockHeader,
  chainId,
  type ChainId,
  contractAddress,
  decodeLog,
  type Event,
  eventKey,
  type RawLog,
} from "./logs.ts";

export interface Project {
  address: string;
  slug: string;
  artist: string;
  block: number;
}

export interface Token {
  project: string;
  tokenId: string;
  owner: string;
  mintBlock: number;
  /** Block of the most recent ownership change. */
  ownerBlock: number;
  /** From `Minted`. Null stays null until evidence arrives. It is never a placeholder value. */
  tokenHash: string | null;
}

interface Undo {
  map: "projects" | "tokens";
  key: string;
  previous: Project | Token | null;
}

interface AppliedBlock {
  number: number;
  hash: string;
  /** Digest of the logs that were applied, so a later read that disagrees is noticed. */
  logs: string;
  undo: Undo[];
}

/** One chain and factory. State for another chain is a different object and never merges with it. */
export interface IndexState {
  readonly chainId: ChainId;
  readonly factory: string;
  /** First block of the index, normally the factory's deployment block. */
  readonly startBlock: number;
  /** Highest height ever declared final. It never falls, and nothing at or below it is rewound. */
  readonly finalized: number;
  readonly blocks: readonly AppliedBlock[];
  readonly projects: ReadonlyMap<string, Project>;
  readonly tokens: ReadonlyMap<string, Token>;
}

/** Every header from `blocks[0]` to the last, contiguous, with all logs that were returned. */
export interface Range {
  chainId: number;
  blocks: BlockHeader[];
  logs: RawLog[];
}

export function createIndex(config: {
  chainId: number;
  factory: string | null;
  startBlock: number;
}): IndexState {
  if (!Number.isSafeInteger(config.startBlock) || config.startBlock < 0) {
    throw new IndexError("range_invalid");
  }
  return {
    chainId: chainId(config.chainId),
    factory: contractAddress(config.factory),
    startBlock: config.startBlock,
    finalized: -1,
    blocks: [],
    projects: new Map(),
    tokens: new Map(),
  };
}

export const checkpointOf = (state: IndexState): { number: number; hash: string } | null => {
  const last = state.blocks.at(-1);
  return last === undefined ? null : { number: last.number, hash: last.hash };
};

export const tokenKey = (project: string, tokenId: string): string => `${project}:${tokenId}`;

export const supplyOf = (state: IndexState, project: string): number =>
  [...state.tokens.values()].filter((t) => t.project === project).length;

/** Drops exact repeats and orders by position. The same identity with other content is an error. */
function normalise(range: Range): Map<string, RawLog[]> {
  const numberOf = new Map(range.blocks.map((b) => [b.hash, b.number]));
  const seen = new Map<string, string>();
  const byBlock = new Map<string, RawLog[]>();
  const positions = new Set<string>();
  for (const log of range.logs) {
    if (log.chainId !== range.chainId) throw new IndexError("chain_mismatch", eventKey(log));
    if (numberOf.get(log.blockHash) !== log.blockNumber) {
      throw new IndexError("log_outside_range", eventKey(log));
    }
    const key = eventKey(log);
    const content = canonicalize(log);
    const known = seen.get(key);
    if (known === content) continue;
    const position = `${log.blockHash}:${log.logIndex}`;
    if (known !== undefined || positions.has(position)) throw new IndexError("log_conflict", key);
    seen.set(key, content);
    positions.add(position);
    byBlock.set(log.blockHash, [...(byBlock.get(log.blockHash) ?? []), log]);
  }
  for (const logs of byBlock.values()) logs.sort((a, b) => a.logIndex - b.logIndex);
  return byBlock;
}

class Draft {
  readonly blocks: AppliedBlock[];
  readonly projects: Map<string, Project>;
  readonly tokens: Map<string, Token>;
  private readonly state: IndexState;

  constructor(state: IndexState) {
    this.state = state;
    this.blocks = [...state.blocks];
    this.projects = new Map(state.projects);
    this.tokens = new Map(state.tokens);
  }

  rewindTo(length: number): void {
    while (this.blocks.length > length) {
      for (const { map, key, previous } of this.blocks.pop()?.undo.toReversed() ?? []) {
        const target = this[map] as Map<string, Project | Token>;
        if (previous === null) target.delete(key);
        else target.set(key, previous);
      }
    }
  }

  apply(header: BlockHeader, logs: RawLog[], digest: string): void {
    const undo: Undo[] = [];
    const setProject = (value: Project): void => {
      undo.push({ map: "projects", key: value.address, previous: null });
      this.projects.set(value.address, value);
    };
    const setToken = (key: string, value: Token): void => {
      undo.push({ map: "tokens", key, previous: this.tokens.get(key) ?? null });
      this.tokens.set(key, value);
    };
    const mints = new Map<string, RawLog>();
    for (const log of logs) {
      const address = log.address.toLowerCase();
      const event = decodeLog(log);
      if (event === null) continue;
      // Anyone can emit these topics, so only the factory and its own projects count.
      if (event.name === "ProjectCreated") {
        if (address !== this.state.factory) continue;
        const project = contractAddress(event.project);
        if (this.projects.has(project)) throw new IndexError("history_inconsistent", project);
        const { slug, artist } = event;
        setProject({ address: project, slug, artist, block: header.number });
      } else if (this.projects.has(address)) {
        const key = tokenKey(address, event.tokenId);
        if (event.name === "Transfer" && event.from === ZERO_ADDRESS) mints.set(key, log);
        if (event.name === "Minted") {
          const transfer = mints.get(key);
          if (transfer?.txHash !== log.txHash || transfer.logIndex + 1 !== log.logIndex)
            throw new IndexError("history_inconsistent", key);
        }
        this.applyToken(address, event, header.number, setToken);
      }
    }
    this.blocks.push({ number: header.number, hash: header.hash, logs: digest, undo });
  }

  /** The pinned contract mints 0, 1, 2, … so any other sequence means that logs are missing. */
  private applyToken(
    project: string,
    event: Exclude<Event, { name: "ProjectCreated" }>,
    block: number,
    setToken: (key: string, value: Token) => void,
  ): void {
    const { tokenId } = event;
    const key = tokenKey(project, tokenId);
    const token = this.tokens.get(key);
    const inconsistent = (): never => {
      throw new IndexError("history_inconsistent", key);
    };
    if (event.name === "Minted") {
      if (token?.mintBlock !== block || token.tokenHash !== null || event.minter !== token.owner)
        return inconsistent();
      setToken(key, { ...token, tokenHash: event.tokenHash });
    } else if (event.to === ZERO_ADDRESS) {
      return inconsistent();
    } else if (event.from === ZERO_ADDRESS) {
      const previous = BigInt(tokenId) - 1n;
      const inOrder = previous < 0n || this.tokens.has(tokenKey(project, previous.toString()));
      if (token !== undefined || !inOrder) return inconsistent();
      const owner = event.to;
      setToken(key, {
        project,
        tokenId,
        owner,
        mintBlock: block,
        ownerBlock: block,
        tokenHash: null,
      });
    } else {
      if (token?.owner !== event.from) return inconsistent();
      setToken(key, { ...token, owner: event.to, ownerBlock: block });
    }
  }
}

/**
 * Applies a range and returns a new state. The input state is never changed, so a failure or an
 * interruption leaves the previous state and its checkpoint intact together.
 *
 * Blocks already applied are compared and skipped. A different block at a known height rewinds to
 * the shared parent. `finalized` is the highest height that may not be rewound. The state remembers
 * it, so leaving it out later does not lift the limit.
 */
export function ingest(state: IndexState, range: Range, declared = -1): IndexState {
  if (!Number.isSafeInteger(declared) || declared < -1) throw new IndexError("range_invalid");
  const finalized = Math.max(state.finalized, declared);
  if (range.chainId !== state.chainId) throw new IndexError("chain_mismatch");
  const [first] = range.blocks;
  if (first === undefined) throw new IndexError("range_invalid");
  range.blocks.forEach((block, i) => {
    if (block.chainId !== state.chainId) throw new IndexError("chain_mismatch", block.hash);
    if (block.number !== first.number + i) throw new IndexError("range_invalid", block.hash);
    if (i > 0 && block.parentHash !== range.blocks[i - 1]?.hash) {
      throw new IndexError("range_unlinked", block.hash);
    }
  });
  if (first.number < state.startBlock) throw new IndexError("range_invalid", first.hash);
  if (first.number > state.startBlock + state.blocks.length) {
    throw new IndexError("range_gap", String(state.startBlock + state.blocks.length));
  }

  const logs = normalise(range);
  const draft = new Draft(state);
  for (const header of range.blocks) {
    const at = header.number - state.startBlock;
    const own = logs.get(header.hash) ?? [];
    const digest = sha256(canonicalize(own));
    const known = draft.blocks[at];
    if (known?.hash === header.hash) {
      if (known.logs !== digest) throw new IndexError("log_set_changed", header.hash);
      continue;
    }
    if (at > 0 && draft.blocks[at - 1]?.hash !== header.parentHash) {
      throw new IndexError("ancestor_unknown", header.hash);
    }
    if (known !== undefined) {
      if (header.number <= finalized) throw new IndexError("finality_violation", header.hash);
      draft.rewindTo(at);
    }
    draft.apply(header, own, digest);
  }
  const { blocks, projects, tokens } = draft;
  return { ...state, finalized, blocks, projects, tokens };
}

const sorted = <T>(map: ReadonlyMap<string, T>): T[] =>
  [...map].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, value]) => value);

/** Digest of the derived facts and the checkpoint. How the state was reached does not affect it. */
export function stateDigest(state: IndexState): string {
  return structuredDigest("index-state/v1", {
    chainId: state.chainId,
    factory: state.factory,
    startBlock: state.startBlock,
    checkpoint: checkpointOf(state),
    projects: sorted(state.projects),
    tokens: sorted(state.tokens),
  });
}

/** Version 1 had no `finalized`, so restoring one would lift the finality limit. It is refused. */
const SNAPSHOT = "index-snapshot/v2";

/** State and checkpoint as one text with one digest, so that they cannot be stored apart. */
export function serialize(state: IndexState): string {
  const body = { ...state, projects: [...state.projects], tokens: [...state.tokens] };
  return canonicalize({ body, digest: structuredDigest(SNAPSHOT, body) });
}

/** Restores a snapshot written by `serialize`. A truncated or edited one is refused. */
export function deserialize(text: string): IndexState {
  let parsed: {
    body: Omit<IndexState, "projects" | "tokens"> & {
      projects: [string, Project][];
      tokens: [string, Token][];
    };
    digest: string;
  };
  try {
    parsed = JSON.parse(text) as typeof parsed;
    if (structuredDigest(SNAPSHOT, parsed.body) !== parsed.digest) throw new Error();
  } catch {
    throw new IndexError("checkpoint_corrupt");
  }
  const { body } = parsed;
  return { ...body, projects: new Map(body.projects), tokens: new Map(body.tokens) };
}

/** Inclusive ranges of at most `size` blocks, as the pinned indexer requests them. */
export function chunks(from: number, to: number, size = 2000): [from: number, to: number][] {
  const out: [number, number][] = [];
  for (let at = from; at <= to; at += size) out.push([at, Math.min(at + size - 1, to)]);
  return out;
}
