// node bench/p5/src/cli.ts [replay|record]
import { writeFileSync } from "node:fs";
import { judgeReplay, serializeManifest } from "@generatedart/artwork-manifest";
import { BrowserLab } from "@generatedart/bench-browser";
import { recordedManifest, recordWork, requestFor } from "./record.ts";
import { replay } from "./replay.ts";
import { WORKS } from "./works.ts";

const command = process.argv[2] ?? "replay";
if (command !== "replay" && command !== "record") throw new Error("use replay or record");
const lab = await BrowserLab.launch();
if (!(lab instanceof BrowserLab)) {
  console.log(JSON.stringify(lab));
  process.exit(3);
}
try {
  for (const work of WORKS) {
    if (command === "record") {
      const { manifest, references } = await recordWork(lab, work);
      const target = new URL(`../fixtures/manifests/${work.name}.json`, import.meta.url);
      writeFileSync(target, serializeManifest(manifest));
      for (const [url, bytes] of references) writeFileSync(url, bytes);
      console.log(`${work.name}: recorded`);
      const flat = (await replay(lab, requestFor(work, manifest))).uniformFrames;
      if (flat.length > 0)
        console.log(`  one flat color at frame ${flat.join(", ")}: is it meant?`);
      continue;
    }
    const manifest = recordedManifest(work);
    const run = await replay(lab, requestFor(work, manifest));
    const verdict = judgeReplay(manifest, run.observation);
    const ok = run.outcome === "completed" && verdict.outcome === "pass";
    // A failure outranks an open question, whichever comes first.
    if (!ok && process.exitCode !== 1)
      process.exitCode = run.outcome === "completed" && verdict.outcome === "inconclusive" ? 3 : 1;
    console.log(
      JSON.stringify({
        work: work.name,
        class: manifest.reproducibility.class,
        evidenceClass: "synthetic",
        run: run.outcome,
        promise: verdict.outcome,
        reasons: [...run.reasons, ...verdict.reasons],
        variation: run.observation.variation,
        // One flat color. Possibly meant, but it can also be a sketch that drew nothing.
        uniformFrames: run.uniformFrames,
        environment: run.observation.environment.engineVersion,
      }),
    );
  }
} finally {
  await lab.close();
}
