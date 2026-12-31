import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { type Sha256, structuredDigest } from "@generatedart/contracts";
import { ConnectorError } from "../../core/contracts/index.ts";
import {
  type Detected,
  type Labelled,
  scoreDetections,
} from "../../qualification/bench/detection.ts";
import { RULES } from "./catalog.ts";

export interface LabelPin {
  readonly projectKey: string;
  readonly revision: string;
  readonly author: string;
  readonly digest: Sha256;
}

interface FrozenLabels {
  readonly schemaVersion: 1;
  readonly projectKey: string;
  readonly revision: string;
  readonly author: string;
  readonly ruleSet: Sha256;
  readonly cases: readonly Labelled[];
}

const MAX_BYTES = 1024 * 1024;
const MAX_CASES = 2_000;
const MIN_CASES = 100;
const CASE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;
const refused = () =>
  new ConnectorError("invalid_request", "private detection evidence is invalid");
const object = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function fromPrivateFile(path: string): unknown {
  if (!isAbsolute(path)) throw refused();
  const resolved = realpathSync(path);
  // A worktree has a .git file. An ordinary clone has a .git directory.
  for (let folder = dirname(resolved); ; folder = dirname(folder)) {
    if (lstatSync(join(folder, ".git"), { throwIfNoEntry: false }) !== undefined) throw refused();
    if (dirname(folder) === folder) break;
  }
  const fd = openSync(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || stat.size > MAX_BYTES)
      throw refused();
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    // Keep the bound even if the private file grows after stat.
    let bytes = 0;
    while (bytes < buffer.length) {
      const read = readSync(fd, buffer, bytes, buffer.length - bytes, null);
      if (read === 0) break;
      bytes += read;
    }
    if (bytes > MAX_BYTES) throw refused();
    return JSON.parse(buffer.toString("utf8", 0, bytes)) as unknown;
  } finally {
    closeSync(fd);
  }
}

function inspect(value: unknown, pin: LabelPin, development: ReadonlySet<string>): FrozenLabels {
  if (
    !object(value) ||
    Object.keys(value).length !== 6 ||
    value["schemaVersion"] !== 1 ||
    value["projectKey"] !== pin.projectKey ||
    value["revision"] !== pin.revision ||
    value["author"] !== pin.author ||
    value["ruleSet"] !== RULES.version ||
    !Array.isArray(value["cases"]) ||
    value["cases"].length > MAX_CASES
  )
    throw refused();
  const cases: Labelled[] = [];
  const seen = new Set(development);
  const knownRules = new Set(RULES.rules.map(({ id }) => id));
  const isRule = (value: unknown): value is string =>
    typeof value === "string" && knownRules.has(value);
  for (const entry of value["cases"] as readonly unknown[]) {
    if (!object(entry) || Object.keys(entry).length !== 2) throw refused();
    const { id, rules } = entry;
    if (
      typeof id !== "string" ||
      !CASE_ID.test(id) ||
      seen.has(id) ||
      !Array.isArray(rules) ||
      rules.length > knownRules.size ||
      !rules.every(isRule) ||
      new Set(rules).size !== rules.length
    )
      throw refused();
    seen.add(id);
    cases.push({ id, rules });
  }
  return {
    schemaVersion: 1,
    projectKey: pin.projectKey,
    revision: pin.revision,
    author: pin.author,
    ruleSet: RULES.version,
    cases,
  };
}

/** The host supplies the trusted pin and public case IDs. Only aggregate counts can leave. */
export function qualifyPrivateDetections(options: {
  readonly path: string | null;
  readonly pin: LabelPin;
  readonly candidateAuthor: string;
  readonly developmentIds: ReadonlySet<string>;
  readonly results: readonly Detected[];
}) {
  const { path, pin, candidateAuthor, developmentIds, results } = options;
  let labels: readonly Labelled[] = [];
  if (path !== null) {
    try {
      if (
        pin.author.trim() === "" ||
        candidateAuthor.trim() === "" ||
        pin.author === candidateAuthor ||
        !CASE_ID.test(pin.projectKey) ||
        !/^[0-9a-f]{40}$/u.test(pin.revision)
      )
        throw refused();
      const manifest = inspect(fromPrivateFile(path), pin, developmentIds);
      if (structuredDigest("cloudflare/security-labels/v1", manifest) !== pin.digest)
        throw refused();
      labels = manifest.cases;
    } catch {
      // File paths, invalid values and holdout IDs are private.
      throw refused();
    }
  }
  const scored = scoreDetections(labels, path === null ? [] : results);
  return {
    cases: labels.length,
    recall: scored.recall,
    falsePositives: scored.falsePositives,
    qualified:
      labels.length >= MIN_CASES &&
      scored.recall.met === true &&
      scored.falsePositives.met === true,
  };
}
