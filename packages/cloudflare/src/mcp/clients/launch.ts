import { isAbsolute } from "node:path";
import { RISKS, type Risk } from "../../core/contracts/index.ts";
import type { Registry } from "../registry/index.ts";

/** How a client starts the server of one project. The only choice in it is the project. */
export interface Launch {
  readonly serverName: string;
  readonly command: string;
  readonly args: readonly string[];
  /** Always empty. The server reads no variable, so there is none to pass. */
  readonly env: Readonly<Record<string, never>>;
}

export interface Installation {
  /** The Node.js binary, as an absolute path. A bare name would depend on the client's PATH. */
  readonly node: string;
  /** The server's entry file, as an absolute path. */
  readonly entry: string;
}

const PATH = /^\/[\w./@+-]{1,400}$/;

/** Fails on anything but plain absolute paths and a project name. */
export function launchFor(project: string, { node, entry }: Installation): Launch {
  if (!/^[a-z][a-z0-9-]{0,39}$/.test(project)) throw new TypeError("the project name is not valid");
  for (const path of [node, entry]) {
    // Characters outside this set could mean something to a shell or to the client's own
    // `${VAR}` expansion.
    if (!isAbsolute(path) || !PATH.test(path) || path.split("/").includes(".."))
      throw new TypeError("a launch path must be absolute and plain");
  }
  return { serverName: `ga-cf-${project}`, command: node, args: [entry, project], env: {} };
}

/** How far a project's agents may go. A supervisor sets it, and it is never raised from here. */
export const STAGES = { read_only: "READ", planning: "PLAN", supervised: "DEV_WRITE" } as const;
export type Stage = keyof typeof STAGES;

/** The part of `toolIds` that a stage permits, for the supervisor to write into the grant. */
export function toolsForStage(registry: Registry, toolIds: Iterable<string>, stage: Stage) {
  const allowed = (risk: Risk) => RISKS.indexOf(risk) <= RISKS.indexOf(STAGES[stage]);
  return new Set(
    [...toolIds].filter((id) => {
      const tool = registry.get(id);
      return tool !== undefined && allowed(tool.descriptor.risk);
    }),
  );
}
