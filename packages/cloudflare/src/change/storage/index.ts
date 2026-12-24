import type { ResourceRef } from "../../core/contracts/index.ts";
import type { ChangeKind } from "../planner/index.ts";
import { CONFIGURE_KINDS } from "./configure.ts";
import { createKinds } from "./create.ts";

export { storageName } from "./create.ts";
export * from "./migration.ts";

/** The changes of #90. `registered` lists the resources that may be created. */
export const storageKinds = (registered: readonly ResourceRef[]): readonly ChangeKind[] => [
  ...createKinds(registered),
  ...CONFIGURE_KINDS,
];
