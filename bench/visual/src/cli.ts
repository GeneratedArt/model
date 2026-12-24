// node bench/visual/src/cli.ts calibrate            both error rates on synthetic images
// node bench/visual/src/cli.ts matrix               every browser cell, unsupported ones included
// node bench/visual/src/cli.ts compare <ref> <png>  each dimension apart
import { readFileSync } from "node:fs";
import { BROWSERS, measureBrowser } from "./browsers.ts";
import { alarms, calibrate, SAME_PLATFORM } from "./calibrate.ts";
import { compareImages } from "./compare.ts";
import { assessPerformance } from "./performance.ts";
import { decodePng, PngError } from "./png.ts";

const [command, reference, candidate] = process.argv.slice(2);
const print = (value: unknown) => {
  console.log(JSON.stringify(value, null, 2));
};
if (command === "calibrate") {
  print(
    calibrate(
      SAME_PLATFORM,
      Array.from({ length: 100 }, (_, i) => i + 1),
    ),
  );
} else if (command === "matrix") {
  const cells = await Promise.all(BROWSERS.map((b) => measureBrowser(b, 10)));
  const base = cells.find((c) => c.status === "measured");
  print(
    cells.map((cell) => {
      if (cell.status !== "measured") return cell;
      return {
        browser: cell.browser,
        status: cell.status,
        version: cell.version,
        graphics: cell.graphics,
        pages: Object.fromEntries(
          Object.entries(cell.captures).map(([name, shots]) => [
            name,
            {
              repeats: shots.length,
              distinctPixels: new Set(shots.map((s) => s.pixelDigest)).size,
              against: base?.browser === cell.browser ? null : base?.browser,
              comparison:
                base === cell || !base?.captures[name]?.[0] || !shots[0]
                  ? null
                  : compareImages(base.captures[name][0], shots[0], SAME_PLATFORM),
            },
          ]),
        ),
        performance: assessPerformance(cell.performance, null),
      };
    }),
  );
} else if (command === "compare" && reference && candidate) {
  try {
    const result = compareImages(
      decodePng(readFileSync(reference)),
      decodePng(readFileSync(candidate)),
      SAME_PLATFORM,
    );
    print(result);
    // A dimension that could not be measured is not a pass.
    process.exitCode = alarms(result) ? 1 : 0;
  } catch (error) {
    if (!(error instanceof PngError)) throw error;
    print({ integrity: { status: "fail", reason: error.code } });
    process.exitCode = 1;
  }
} else {
  console.error("usage: cli.ts calibrate | matrix | compare <reference.png> <candidate.png>");
  process.exitCode = 2;
}
