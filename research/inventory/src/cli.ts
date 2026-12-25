import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { insideWorkTree, privateDir, writePrivate } from "./private.ts";
import { publicSummary, reconcile } from "./reconcile.ts";
import type { Inventory, InventoryInput } from "./types.ts";

/** Parser messages quote the text they stopped at, and that text can be private. */
function load(path: string, what: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    console.error(`the ${what} could not be read as JSON`);
    process.exit(1);
  }
}

const [input, home] = process.argv.slice(2);
if (input === undefined) {
  console.error("usage: cli.ts <observation.json> [private-directory]");
  process.exit(2);
}
if (home === undefined && insideWorkTree(input)) {
  // The committed example is synthetic, so it is shown and not staged.
  const { inventory } = reconcile(null, load(input, "observation") as InventoryInput);
  console.log(JSON.stringify(publicSummary(inventory), null, 2));
} else {
  const dir = privateDir(home);
  const file = join(dir, "inventory.json");
  const previous = existsSync(file) ? (load(file, "stored inventory") as Inventory) : null;
  const observation = load(input, "observation") as InventoryInput;
  const { inventory, changes } = reconcile(previous, observation);
  writePrivate(dir, "inventory.json", `${JSON.stringify(inventory, null, 2)}\n`);
  console.log(
    JSON.stringify(
      {
        added: changes.added.length,
        changed: changes.changed.length,
        unchanged: changes.unchanged,
        ...publicSummary(inventory),
      },
      null,
      2,
    ),
  );
}
