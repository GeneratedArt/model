#!/usr/bin/env node
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  DriveIndex,
  GoogleDriveProvider,
  offlinePoppler,
} from "../../../packages/ingest-drive/src/index.ts";
import type { RightsGraph } from "../../../governance/rights/src/index.ts";
import { Checkpoint } from "../../../governance/revocation-replay/src/checkpoint.ts";
import { authority, Journal, sameHead } from "../../../governance/revocation-replay/src/journal.ts";
import {
  driveProfile,
  inventoryRecipe,
  readPrivateJson,
  readPrivateText,
  researchBindings,
} from "./drive-profile.ts";
import { collectDriveObservation } from "./drive-observation.ts";
import { privateDir, writePrivate } from "./private.ts";
import { publicSummary, reconcile } from "./reconcile.ts";
import { researchRights } from "./research-rights.ts";
import { researchWorkspace } from "./research-workspace.ts";
import type { Inventory } from "./types.ts";

const known = new Set([
  "drive_authority_must_be_separate",
  "drive_private_input_unavailable",
  "drive_readonly_token_unavailable",
  "invalid_drive_private_path",
  "invalid_drive_profile",
  "invalid_rights_graph",
  "duplicate_research_binding",
  "research_authority_changed",
  "research_refresh_unavailable",
  "revocation_checkpoint_unavailable",
  "revocation_journal_unavailable",
  "invalid_revocation_checkpoint",
  "root_access_denied",
  "feed_access_denied",
  "root_not_found",
  "invalid_research_query",
  "research_project_mismatch",
]);

const [command, profileFile, queryFile, ...extra] = process.argv.slice(2);
if (
  profileFile === undefined ||
  !["sync", "inventory", "query"].includes(command ?? "") ||
  (command === "query") !== (queryFile !== undefined) ||
  extra.length !== 0
) {
  process.stderr.write(
    "Usage: drive-cli.ts sync|inventory <private-profile.json> or query <private-profile.json> <private-query.txt>\n",
  );
  process.exitCode = 2;
} else {
  let journal: Journal | undefined;
  let index: DriveIndex | undefined;
  try {
    const config = driveProfile(readPrivateJson(profileFile, 16_384));
    const token = async () => {
      const current = readPrivateText(
        config.credentialFile,
        8192,
        "drive_readonly_token_unavailable",
      ).trim();
      if (!/^[A-Za-z0-9._~+/-]+={0,2}$/u.test(current))
        throw new Error("drive_readonly_token_unavailable");
      return current;
    };
    await token();
    const now = () => new Date().toISOString();
    journal = Journal.open(config.journalFile, config.project);
    const checkpoint = new Checkpoint(config.checkpointDirectory);
    const current = authority(journal, () => checkpoint.read());
    current(now());
    const access = researchRights({
      graph: readPrivateJson(config.rightsGraphFile) as RightsGraph,
      authority: current,
      scope: config.rootId,
      bindings: researchBindings(readPrivateJson(config.bindingsFile)),
    });
    const directory = privateDir(config.indexDirectory);
    index = new DriveIndex(join(directory, "drive.sqlite"));
    const provider = new GoogleDriveProvider({
      fetch: globalThis.fetch,
      token,
      scope: {
        rootId: config.rootId,
        ...(config.sharedDriveId === undefined ? {} : { sharedDriveId: config.sharedDriveId }),
      },
      ...(config.pdf ? { pdf: offlinePoppler() } : {}),
    });
    const workspace = researchWorkspace({
      ...config,
      index,
      provider,
      authority: current,
      access,
      now,
    });
    if (command === "query" && queryFile !== undefined) {
      const query = readPrivateText(queryFile, 2048, "drive_private_input_unavailable").trim();
      const result = await workspace.query(query);
      let verified = 0;
      const before = current(now()).head;
      for (const { handle } of result.hits) if ((await workspace.read(handle)) !== null) verified++;
      if (!sameHead(before, current(now()).head)) throw new Error("research_authority_changed");
      console.log(JSON.stringify({ receipt: result.receipt, verifiedHits: verified }));
    } else if (command === "inventory") {
      const recipe =
        config.recipeFile === undefined
          ? null
          : inventoryRecipe(readPrivateJson(config.recipeFile, 32_768));
      const receipt = await workspace.refresh(true);
      const listing = index.listing(now());
      if (recipe === null) {
        writePrivate(directory, "drive-listing.json", `${JSON.stringify(listing, null, 2)}\n`);
        console.log(
          JSON.stringify({
            receipt,
            register: "PENDING_REGISTER_LOOKUP",
            observedFiles: listing.files.length,
          }),
        );
      } else {
        const before = current(now()).head;
        const observation = await collectDriveObservation(
          provider,
          listing,
          recipe,
          access.rights,
          now,
        );
        if (!sameHead(before, current(now()).head)) throw new Error("research_authority_changed");
        const file = join(directory, "inventory.json");
        const previous = existsSync(file)
          ? (readPrivateJson(file, 8 * 1024 ** 2) as Inventory)
          : null;
        const { inventory, changes } = reconcile(previous, observation);
        writePrivate(directory, "inventory.json", `${JSON.stringify(inventory, null, 2)}\n`);
        console.log(
          JSON.stringify({
            receipt,
            summary: publicSummary(inventory),
            changes: {
              added: changes.added.length,
              changed: changes.changed.length,
              unchanged: changes.unchanged,
            },
          }),
        );
      }
    } else {
      console.log(JSON.stringify({ receipt: await workspace.refresh() }));
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : "";
    console.log(
      JSON.stringify({
        status: "BLOCKED",
        reason: known.has(detail) ? detail : "research_operation_unavailable",
        register: "PENDING_REGISTER_LOOKUP",
      }),
    );
    process.exitCode = 1;
  } finally {
    index?.close();
    journal?.close();
  }
}
