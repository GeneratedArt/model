import type { ToolDescriptor } from "../descriptor.ts";
import { change, connector } from "./change.ts";
import { compute, network, optionalServices, scope, storage } from "./inventory.ts";
import { diagnosis, telemetry } from "./signals.ts";

/**
 * Every tool the connector plans to offer. Being listed grants nothing: a tool works only once
 * its operations are verified in the manifest, an adapter serves it and a grant names it.
 */
export const CATALOGUE: readonly ToolDescriptor[] = [
  ...connector,
  ...scope,
  ...compute,
  ...storage,
  ...optionalServices,
  ...network,
  ...telemetry,
  ...diagnosis,
  ...change,
];
