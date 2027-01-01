import { sceneGlb, verifySceneGlb } from "./interchange.ts";
import { reviseScene, type Controls } from "./scene.ts";

const forms = ["ring", "terrain", "ribbon"] as const;
const fixture = (form: Controls["form"]): Controls => ({
  version: 1,
  form,
  count: 8,
  spacing: 0.6,
  scale: 0.4,
  time: 0.5,
  material: "paper",
});
const args = process.argv.slice(2);
const selected = forms.find((form) => form === args[1]);
if (args.length === 2 && args[0] === "--glb" && selected !== undefined) {
  const controls = fixture(selected);
  const artifact = sceneGlb(controls);
  if (verifySceneGlb(controls, artifact.bytes).status !== "matches")
    throw new Error("scene_readback_failed");
  process.stdout.write(artifact.bytes);
} else if (args.length === 0) {
  const reports = forms.map((form) => {
    const controls = fixture(form);
    const artifact = sceneGlb(controls);
    const before = verifySceneGlb(controls, artifact.bytes);
    const { scene, inverse } = reviseScene(controls, {
      base: before.scene,
      field: "scale",
      value: 0.8,
    });
    const revised = sceneGlb(scene.controls);
    const after = verifySceneGlb(scene.controls, revised.bytes);
    const restored = sceneGlb(reviseScene(scene.controls, inverse).scene.controls);
    return {
      form,
      before,
      after,
      inverseRestores: restored.digest === artifact.digest,
      losses: artifact.losses,
    };
  });
  console.log(JSON.stringify({ version: 1, evidenceClass: "synthetic", reports }, null, 2));
  if (
    reports.some(
      ({ before, after, inverseRestores }) =>
        before.status !== "matches" || after.status !== "matches" || !inverseRestores,
    )
  )
    process.exitCode = 1;
} else {
  console.error(
    "usage: node labs/procedural-authoring/src/experiment.ts [--glb ring|terrain|ribbon]",
  );
  process.exitCode = 2;
}
