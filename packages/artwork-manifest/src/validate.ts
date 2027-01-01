import { readFileSync } from "node:fs";
import { canonicalize, ContractError, isSafeRelativePath } from "@generatedart/contracts";
import { Ajv } from "ajv";
import {
  bundleDigest,
  intentDigest,
  manifestDigest,
  recipeDigest,
  sampleDigest,
  tokenIdentity,
} from "./digests.ts";
import type { ArtworkManifest } from "./generated/manifest.ts";
import { isArtistMapping, mapSeed } from "./seed.ts";

export interface ManifestProblem {
  /** JSON pointer. */
  path: string;
  rule: string;
}

const shape = new Ajv({ strict: true, strictTypes: false, strictRequired: false }).compile(
  JSON.parse(
    readFileSync(new URL("../schemas/artwork-manifest.v1.schema.json", import.meta.url), "utf8"),
  ) as object,
);

/** A wallet, email address or raw key has no place in a permanent public record. */
const PERSONAL = /0x[0-9a-f]{40}(?![0-9a-f])|[^\s@]@[^\s@]{1,255}\.[a-z]{2,}/i;
/** The one place where an address, that of the contract, belongs. */
const CHECKED_BY_FORMAT = /^\/mint\//;

function* leaves(value: unknown, path = ""): Generator<[string, unknown]> {
  if (typeof value === "object" && value !== null) {
    for (const [key, item] of Object.entries(value)) yield* leaves(item, `${path}/${key}`);
  } else yield [path, value];
}

/** Every rule JSON Schema cannot express. Assumes the shape is already valid. */
function semanticProblems(m: ArtworkManifest): ManifestProblem[] {
  const out: ManifestProblem[] = [];
  const need = (ok: boolean, path: string, rule: string) => {
    if (!ok) out.push({ path, rule });
  };
  const unique = (values: string[], path: string) => {
    need(new Set(values).size === values.length, path, "entries repeat");
  };

  const recipe = recipeDigest(m);
  for (const [path, value] of leaves(m)) {
    if (typeof value === "string") {
      if (path.endsWith("At") || path.endsWith("/validUntil")) {
        const time = Date.parse(value);
        need(
          !Number.isNaN(time) && new Date(time).toISOString() === value,
          path,
          "not a real instant",
        );
      }
      if (!CHECKED_BY_FORMAT.test(path)) {
        need(!PERSONAL.test(value), path, "looks like a personal address");
      }
    }
    // Negative zero survives in memory but not in canonical bytes, so the record would lie.
    need(!Object.is(value, -0), path, "negative zero has no canonical form");
  }

  const { layout, bundleCid } = m.ipfs;
  if (layout !== null && bundleCid !== null) {
    need(
      bundleCid.startsWith("Qm") === (layout.cidVersion === 0),
      "/ipfs/layout/cidVersion",
      "is not the version of the CID",
    );
  }
  if (layout?.cidVersion === 0) {
    need(
      layout.codec === "dag-pb" && !layout.rawLeaves,
      "/ipfs/layout",
      "CIDv0 is dag-pb without raw leaves",
    );
  }

  const paths = m.bundle.files.map((f) => f.path);
  m.bundle.files.forEach((f, i) => {
    need(isSafeRelativePath(f.path), `/bundle/files/${i}/path`, "path is not normalized");
    need(f.path === f.path.normalize("NFC"), `/bundle/files/${i}/path`, "path is not NFC");
  });
  // Drive letters, and characters that are invisible or turn the reading direction.
  const folded = new Set(paths.map((p) => p.toLowerCase()));
  paths.forEach((p, i) => {
    need(!/[:\p{Cf}]/u.test(p), `/bundle/files/${i}/path`, "path has a misleading character");
    const parts = p.toLowerCase().split("/");
    need(
      parts.every((_, k) => k === 0 || !folded.has(parts.slice(0, k).join("/"))),
      `/bundle/files/${i}/path`,
      "path runs through a file",
    );
  });
  unique(
    paths.map((p) => p.toLowerCase()),
    "/bundle/files",
  );
  need(paths.includes(m.bundle.entrypoint), "/bundle/entrypoint", "file is not in the bundle");
  need(m.bundle.digest === bundleDigest(m.bundle.files), "/bundle/digest", "does not match files");
  m.dependencies.forEach((d, i) => {
    need(
      d.files.every((f) => paths.includes(f)),
      `/dependencies/${i}/files`,
      "file is not in the bundle",
    );
  });
  unique(
    m.dependencies.map((d) => d.name),
    "/dependencies",
  );
  unique(
    m.externalInputs.map((d) => d.name),
    "/externalInputs",
  );
  unique(
    m.parameters.map((p) => p.name),
    "/parameters",
  );
  unique(
    m.seed.streams.map((s) => s.name),
    "/seed/streams",
  );

  checkSeed(m, need);
  checkClass(m, need);
  m.outputs.forEach((output, i) => {
    need(
      !output.mediaType.toLowerCase().startsWith("audio/"),
      `/outputs/${i}/mediaType`,
      "audio-only evidence needs a separate replay companion",
    );
  });

  const approval = m.intentApproval;
  if (approval.status === "approved") {
    need(
      approval.approvedBy === m.artwork.artistId,
      "/intentApproval/approvedBy",
      "must be the artist",
    );
    need(approval.approvedAt !== null, "/intentApproval/approvedAt", "required once approved");
    need(
      approval.approvedAt === null || approval.approvedAt <= m.provenance.createdAt,
      "/intentApproval/approvedAt",
      "is later than the record",
    );
    need(
      approval.evidenceDigest !== null,
      "/intentApproval/evidenceDigest",
      "required once approved",
    );
    need(
      approval.intentDigest === intentDigest(m),
      "/intentApproval/intentDigest",
      "the approved intent is not this one",
    );
    // A minted record shows another token, so it can only name the sample, not recompute it.
    const { sampleDigest: sample } = approval;
    need(
      m.seed.source === "token-hash"
        ? sample !== null
        : sample === (m.seed.source === "sample" ? sampleDigest(m) : null),
      "/intentApproval/sampleDigest",
      "must name the approved sample",
    );
  }

  if (m.status !== "draft") {
    need(m.source.commit !== null, "/source/commit", "required after draft");
    need(m.source.tag !== null, "/source/tag", "required after draft");
    need(m.source.tree !== null, "/source/tree", "required after draft");
    need(m.ipfs.layout !== null, "/ipfs/layout", "required after draft");
    need(m.ipfs.bundleCid !== null, "/ipfs/bundleCid", "required after draft");
    need(approval.status === "approved", "/intentApproval/status", "required after draft");
  }
  if (m.status === "released") {
    // A minted work cannot be unminted, so its rights may lapse and still be recorded. A
    // release needs them on the day it is recorded.
    const day = m.provenance.createdAt;
    need(
      m.rights.uses.some(
        (u) =>
          u.purpose === "display" &&
          u.outcome === "eligible" &&
          u.evaluatedAt <= day &&
          (u.validUntil === null || day < u.validUntil),
      ),
      "/rights/uses",
      "release needs display rights in force",
    );
  }
  const minted = m.status === "minted";
  need(
    (m.mint !== null) === minted,
    "/mint",
    minted ? "a mint reference is required" : "not minted",
  );
  need((m.token !== null) === minted, "/token", minted ? "a token is required" : "not minted");
  unique(
    m.rights.uses.map((u) => u.purpose),
    "/rights/uses",
  );
  if (m.rights.uses.length > 0) {
    need(m.rights.graphDigest !== null, "/rights/graphDigest", "decisions need their graph");
    need(
      m.rights.subject === m.artwork.projectId,
      "/rights/subject",
      "decisions are about another project",
    );
    need(
      m.rights.uses.every((u) => u.validUntil === null || u.evaluatedAt < u.validUntil),
      "/rights/uses",
      "a decision ends before it was made",
    );
    need(m.rights.policyVersion !== null, "/rights/policyVersion", "decisions need their policy");
  }

  m.outputs.forEach((o, i) => {
    need(
      o.width === Math.round(m.frame.width * m.frame.devicePixelRatio) &&
        o.height === Math.round(m.frame.height * m.frame.devicePixelRatio),
      `/outputs/${i}`,
      "raster size does not match the frame",
    );
  });
  m.verification.forEach((v, i) => {
    need(
      v.verifiedBy !== m.provenance.createdBy,
      `/verification/${i}/verifiedBy`,
      "verification must be independent",
    );
    need(
      v.recipeDigest === recipe,
      `/verification/${i}/recipeDigest`,
      "verified a different recipe",
    );
  });
  need(
    m.provenance.parents.every((p) => p.manifestId !== m.id),
    "/provenance/parents",
    "a manifest cannot be its own parent",
  );
  return out;
}

type Need = (ok: boolean, path: string, rule: string) => void;

function checkSeed(m: ArtworkManifest, need: Need): void {
  const { source, input, mapping, seed32, streams } = m.seed;
  if (source === "none") {
    need(input === null && mapping === null && seed32 === null, "/seed", "no seed was declared");
    need(
      streams.every((s) => s.seeding === "unseeded" || s.seeding === "constant"),
      "/seed/streams",
      "a stream needs a seed that was not declared",
    );
    return;
  }
  need(input !== null, "/seed/input", "required for this source");
  need(mapping !== null, "/seed/mapping", "required for this source");
  if (source === "token-hash") {
    need(m.token !== null && input === m.token.tokenHash, "/seed/input", "is not the token hash");
  } else
    need(
      m.status !== "minted" || source === "fixed",
      "/seed/source",
      "a minted work uses its token",
    );
  if (input === null || mapping === null) return;
  const expected = mapSeed(mapping, input);
  if (expected === undefined) need(isArtistMapping(mapping), "/seed/mapping", "unknown mapping");
  else need(seed32 === expected, "/seed/seed32", "does not follow from the input");
}

function checkClass(m: ArtworkManifest, need: Need): void {
  const r = m.reproducibility;
  const live = m.externalInputs.filter((x) => x.digest === null);
  const settled = m.status !== "draft";
  if (r.class === "variable") {
    const v = r.expectedVariation;
    need(
      v === null || v.minDistinct <= v.samples,
      "/reproducibility/expectedVariation",
      "impossible",
    );
    return;
  }
  // The other three promise a repeatable result, so nothing may vary unrecorded.
  need(
    m.frame.clock.mode !== "realtime",
    "/frame/clock/mode",
    "a repeatable work needs a fixed clock",
  );
  need(
    m.seed.streams.every((s) => s.seeding !== "unseeded"),
    "/seed/streams",
    "a repeatable work cannot use unseeded randomness",
  );
  need(live.length === 0, "/externalInputs", "a repeatable work needs recorded inputs");
  need(
    !settled || r.checkpoints.length > 0,
    "/reproducibility/checkpoints",
    "required after draft",
  );
  const marks = r.checkpoints.map((c) => ("frame" in c ? c.frame : c.event));
  need(
    new Set(marks).size === marks.length,
    "/reproducibility/checkpoints",
    "one frame or event has two checkpoints",
  );
  if (r.class === "interactive") {
    need(
      !settled || r.traceDigest !== null,
      "/reproducibility/traceDigest",
      "required after draft",
    );
    need(
      m.externalInputs.some((x) => x.kind === "pointer" || x.kind === "keyboard"),
      "/externalInputs",
      "an interactive work declares its input device",
    );
    return;
  }
  need(
    r.checkpoints.every((c) => m.frame.clock.captureFrames.includes(c.frame)),
    "/reproducibility/checkpoints",
    "checkpoint frame is not captured",
  );
  if (r.class === "frozen") {
    need(
      !settled || m.runtime.pinnedEnvironment !== null,
      "/runtime/pinnedEnvironment",
      "exact pixels need a pinned environment",
    );
    const seen = new Map<string, string | null>();
    m.outputs.forEach((o, i) => {
      if (o.mediaType !== "image/png") return;
      const key = canonicalize([o.frame, o.environment]);
      const before = seen.get(key);
      need(
        o.frame === null || before == null || o.rgbaDigest === null || before === o.rgbaDigest,
        `/outputs/${i}/rgbaDigest`,
        "differs from another output of this frame",
      );
      if (before == null) seen.set(key, o.rgbaDigest);
    });
    const pinned = m.runtime.pinnedEnvironment;
    if (pinned === null) return;
    need(
      pinned.graphicsApi === m.runtime.requires.graphicsApi,
      "/runtime/pinnedEnvironment/graphicsApi",
      "is not the one the work requires",
    );
    const promised = new Map(r.checkpoints.map((c) => [c.frame, c.rgbaDigest]));
    m.outputs.forEach((o, i) => {
      const expected = o.frame === null ? undefined : promised.get(o.frame);
      need(
        o.mediaType !== "image/png" ||
          expected === undefined ||
          expected === o.rgbaDigest ||
          canonicalize(o.environment) !== canonicalize(pinned),
        `/outputs/${i}/rgbaDigest`,
        "is not the picture promised for this frame",
      );
    });
  } else {
    need(
      r.maxChannelDelta > 0 || r.maxChangedPixelRatio > 0,
      "/reproducibility",
      "a zero tolerance is the frozen class",
    );
    need(
      r.maxChannelDelta < 255 && r.maxChangedPixelRatio < 1,
      "/reproducibility",
      "a tolerance that nothing can exceed promises nothing",
    );
  }
}

/** All problems. An empty list means the manifest is valid. */
export function manifestProblems(value: unknown): ManifestProblem[] {
  if (!shape(value)) {
    return (shape.errors ?? []).map((e) => ({ path: e.instancePath, rule: e.keyword }));
  }
  return semanticProblems(value as ArtworkManifest);
}

export function validateManifest(value: unknown): ArtworkManifest {
  const version = (value as { schemaVersion?: unknown } | null)?.schemaVersion;
  if (version !== undefined && version !== 1) {
    throw new ContractError("unsupported_version", "only version 1 is supported", "/schemaVersion");
  }
  const code = shape(value) ? "semantic_violation" : "schema_violation";
  const problem = manifestProblems(value)[0];
  if (problem) throw new ContractError(code, problem.rule, problem.path);
  return value as ArtworkManifest;
}

/** One canonical line, newline included. */
export function serializeManifest(m: ArtworkManifest, targetVersion = 1): string {
  if (targetVersion !== 1)
    throw new ContractError("unsupported_version", "only version 1 is supported", "/schemaVersion");
  return `${canonicalize(validateManifest(m))}\n`;
}

/** Accepts only canonical bytes, which also rejects duplicate keys and lossy numbers. */
export function parseManifest(text: string): ArtworkManifest {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ContractError("invalid_json", "not JSON");
  }
  if (`${canonicalize(value)}\n` !== text) {
    throw new ContractError("not_canonical", "bytes are not in canonical form");
  }
  return validateManifest(value);
}

/** Checks parent links across a set of valid manifests. */
export function lineageProblems(manifests: ArtworkManifest[]): ManifestProblem[] {
  const out: ManifestProblem[] = [];
  const byId = new Map(manifests.map((m) => [m.id, m]));
  if (byId.size !== manifests.length) out.push({ path: "", rule: "manifest identifiers repeat" });
  for (const m of manifests) {
    const add = (rule: string) => out.push({ path: `/${m.id}/provenance/parents`, rule });
    for (const link of m.provenance.parents) {
      const parent = byId.get(link.manifestId);
      if (!parent) add("parent is missing");
      else if (manifestDigest(parent) !== link.digest) add("parent has changed");
      else if (link.relation === "supersedes") {
        if (parent.artwork.projectId !== m.artwork.projectId) add("supersedes another project");
        if (parent.artwork.artistId !== m.artwork.artistId) add("supersedes another artist");
        if (parent.provenance.evidenceClass !== m.provenance.evidenceClass)
          add("supersedes another class of evidence");
        if (parent.provenance.createdAt > m.provenance.createdAt) add("is older than its parent");
        const before = tokenIdentity(parent);
        // A correction may not turn one minted token into another.
        if (before !== null && before !== tokenIdentity(m)) add("changes the token identity");
        else if (parent.mint !== null && canonicalize(parent.mint) !== canonicalize(m.mint))
          add("changes the mint");
        const [was, is] = [parent.intentApproval, m.intentApproval];
        // Nothing is approved again once it is minted. Before that, one act of approval has
        // one example, and a new example needs new evidence and a new time.
        const same =
          parent.mint !== null ||
          is.approvedAt === was.approvedAt ||
          is.evidenceDigest === was.evidenceDigest;
        if (was.status === "approved" && same && is.sampleDigest !== was.sampleDigest)
          add("changes the approved sample");
        if (parent.mint !== null && canonicalize(was) !== canonicalize(is))
          add("changes the approval of a minted work");
      }
    }
  }
  // Digest links make a real cycle infeasible, so any cycle already shows as a changed parent.
  return out;
}
