import { readFileSync } from "node:fs";
import { createManifest } from "./manifest.ts";
import { S3_OPERATIONS } from "./s3.ts";
import { SELECTIONS } from "./selection.ts";
import { REVIEWED_TRANSPORTS } from "./transport-pin.ts";
import type { UpstreamPin } from "./upstream.ts";

export * from "./drift.ts";
export * from "./inventory.ts";
export * from "./manifest.ts";
export * from "./s3.ts";
export * from "./sdk.ts";
export * from "./selection.ts";
export * from "./upstream.ts";
export * from "./transport-pin.ts";

/** The reviewed excerpt of the provider's schema. Written by `cli.ts pin`. */
export const UPSTREAM = JSON.parse(
  readFileSync(new URL("./upstream.v1.json", import.meta.url), "utf8"),
) as UpstreamPin;

export const MANIFEST = createManifest(SELECTIONS, UPSTREAM, {
  extra: S3_OPERATIONS,
  transportPin: REVIEWED_TRANSPORTS,
});
