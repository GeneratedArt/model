import type { DriveIndex, Hit } from "../../../packages/ingest-drive/src/index-store.ts";
import { permits, type RightsPort } from "../../../packages/ingest-drive/src/rights.ts";
import { bindChunk, readChunk, type ChunkGrant } from "./chunks.ts";
import { sameHead, type Authority, type GrantRef, type Replay } from "./journal.ts";
import { driveRights, type GrantLookup } from "./ports.ts";

/** Trusted host port for a qualified local runner. Qualification is checked outside the runner. */
export interface LocalEncoder {
  readonly model: string;
  readonly receipt: string;
  readonly dimensions: number;
  encode(text: string): Promise<readonly number[]>;
}

interface Options {
  readonly index: DriveIndex;
  readonly rights: RightsPort;
  readonly authority: Authority;
  readonly lookup: GrantLookup;
  readonly now: () => string;
  readonly encoder: LocalEncoder;
  readonly verifyLocal: (model: string, receipt: string, at: string) => unknown;
}

interface Entry {
  readonly token: ChunkGrant;
  readonly transform: GrantRef;
  readonly citation: Omit<Hit, "text" | "score">;
  readonly vector: readonly number[];
}

function unit(values: unknown, dimensions: number): number[] {
  if (!Array.isArray(values) || values.length !== dimensions)
    throw new Error("semantic_vector_invalid");
  const vector = Array.from(values as unknown[], (value) => {
    if (typeof value !== "number" || !Number.isFinite(value))
      throw new Error("semantic_vector_invalid");
    return value;
  });
  const norm = Math.hypot(...vector);
  if (!Number.isFinite(norm) || norm === 0) throw new Error("semantic_vector_invalid");
  return vector.map((value) => value / norm);
}

/**
 * An in-memory projection of the current private Drive index. Never serialize its vectors.
 * A new epoch, source revision or lost encoder grant requires a rebuild.
 */
export async function buildSemanticIndex(options: Options) {
  const { index, authority, lookup, now, encoder, verifyLocal } = options;
  // Hold a fixed identity, dimensions and runner for this generation.
  const { model, receipt, dimensions } = encoder;
  const encode = encoder.encode.bind(encoder);
  if (
    !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u.test(model) ||
    !/^sha256:[0-9a-f]{64}$/u.test(receipt) ||
    !Number.isSafeInteger(dimensions) ||
    dimensions < 1 ||
    dimensions > 1024
  )
    throw new Error("semantic_encoder_unavailable");
  const rights = driveRights(options.rights, authority, lookup);
  const start = authority(now());
  const state = index.stateDigest();
  async function embed(text: string): Promise<number[]> {
    let candidate: readonly number[];
    try {
      candidate = await encode(text);
    } catch {
      throw new Error("semantic_encoder_failure");
    }
    return unit(candidate, dimensions);
  }

  let entries: Entry[] = [];
  let usable = true;
  function invalidate(): never {
    usable = false;
    entries = [];
    throw new Error("semantic_index_unavailable");
  }

  function current(checkProjection = true): Replay {
    if (!usable) return invalidate();
    try {
      const view = authority(now());
      if (
        sameHead(start.head, view.head) &&
        (!checkProjection || state === index.stateDigest()) &&
        verifyLocal(model, receipt, view.at) === true
      )
        return view;
    } catch {
      return invalidate();
    }
    return invalidate();
  }

  function grantOf(view: Replay, hit: Hit, purpose: "index" | "transform"): GrantRef | null {
    const ref = lookup(hit.fileId, hit.revision, purpose);
    return ref !== null &&
      ref.subject === hit.fileId &&
      ref.revision === hit.revision &&
      ref.purpose === purpose &&
      view.permission(ref) === "eligible"
      ? { ...ref }
      : null;
  }

  function unchangedGrant(ref: GrantRef): boolean {
    const active = lookup(ref.subject, ref.revision, ref.purpose);
    return active !== null && active.scope === ref.scope && active.decision === ref.decision;
  }

  function mayTransform(view: Replay, entry: Pick<Entry, "transform" | "token">) {
    return (
      unchangedGrant(entry.transform) &&
      unchangedGrant(entry.token.source) &&
      view.permission(entry.transform) === "eligible" &&
      view.permission(entry.token.source) === "eligible" &&
      permits(rights, entry.transform.subject, "transform", view.at, entry.transform.revision) &&
      permits(rights, entry.token.source.subject, "index", view.at, entry.token.source.revision)
    );
  }

  for (const hit of index.passages({ rights, purpose: "transform", at: current().at })) {
    const view = current(false);
    const transform = grantOf(view, hit, "transform");
    const source = grantOf(view, hit, "index");
    if (source === null || transform === null) continue;
    const token = bindChunk(hit, source, authority, view.at);
    if (token === null) continue;
    const text = readChunk(index, token, rights, authority, now);
    if (text === null || !mayTransform(current(false), { token, transform })) continue;
    const vector = await embed(text);
    if (!mayTransform(current(false), { token, transform })) return invalidate();
    const { text: _text, score: _score, ...citation } = hit;
    entries.push({ token, transform, citation, vector });
  }
  current();

  return {
    /** Epoch and model receipt are private; callers may report counts without source identities. */
    version: 1 as const,
    epoch: start.head.epoch,
    async search(query: string, limit = 10): Promise<Hit[]> {
      if (
        typeof query !== "string" ||
        query.length > 2000 ||
        query.trim() === "" ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 50
      )
        throw new Error("semantic_query_invalid");
      const before = current();
      // Prune expired or quietly removed permissions before ranking any user query.
      entries = entries.filter((entry) => mayTransform(before, entry));
      if (entries.length === 0) return [];
      const queryVector = await embed(query);
      const after = current();
      entries = entries.filter((entry) => mayTransform(after, entry));
      const ranked = entries
        .map((entry) => ({
          entry,
          score: entry.vector.reduce((sum, value, i) => sum + value * (queryVector[i] ?? 0), 0),
        }))
        .filter(({ score }) => score > 0)
        .sort(
          (a, b) =>
            b.score - a.score || a.entry.token.handle.localeCompare(b.entry.token.handle, "en"),
        );
      const hits: Hit[] = [];
      const seen = new Set<string>();
      for (const { entry, score } of ranked) {
        if (hits.length >= limit) break;
        if (seen.has(entry.token.contentDigest)) continue;
        const text = readChunk(index, entry.token, rights, authority, now);
        if (text !== null) {
          seen.add(entry.token.contentDigest);
          hits.push({ ...entry.citation, text, score });
        }
      }
      const last = current();
      const admitted = new Set(
        entries.filter((entry) => mayTransform(last, entry)).map((entry) => entry.token.handle),
      );
      current(false);
      return hits.filter((hit) => admitted.has(hit.handle));
    },
  };
}
