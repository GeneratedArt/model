import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { encodeGlb } from "../../../bench/procedural-3d/src/gltf.ts";
import {
  cameraEvidence,
  daylight,
  turntable,
  type Camera,
} from "../../../bench/procedural-3d/src/rig.ts";
import { cutaway } from "../../../bench/procedural-3d/src/section.ts";
import type { Instance } from "../../../bench/procedural-3d/src/mesh.ts";
import { approveBrief, sourceFor } from "../../../native/contracts/src/artist-brief/brief.ts";
import { deliverScene } from "../../concept-scenes/src/delivery.ts";
import { sceneFromBrief, spatialWords } from "../../concept-scenes/src/scene.ts";
import { pavilion } from "./pavilion.ts";
import { PROFILES, type ProfileId } from "./profiles.ts";

const requestedRoot = process.argv[2];
if (!requestedRoot || process.argv.length !== 3) throw new Error("expected_new_study_directory");
const output: string = requestedRoot;
mkdirSync(output);

const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const start = performance.now();

function drawings(study: ReturnType<typeof pavilion>) {
  const scale = 23.5;
  const coord = (value: number) => value.toFixed(3);
  const x = (n: number) => 117 + n * scale;
  const y = (n: number) => 191 - n * scale;
  const floorOutline = (coords: readonly number[], id: string) => {
    const [xa = 0, za = 0, xb = 0, zb = 0] = coords;
    const floor = id === "floor";
    return `<rect data-object="${id}" x="${coord(x(xa))}" y="${coord(x(za))}" width="${coord((xb - xa) * scale)}" height="${coord((zb - za) * scale)}" fill="${floor ? "#202d37" : "#b58655"}" opacity="${floor ? "1" : "0.68"}"/>`;
  };
  const elevationOutline = ({ id, outline }: (typeof study.elevation)[number]) => {
    const [za = 0, ya = 0, zb = 0, yb = 0] = outline;
    return `<rect data-object="${id}" x="${coord(x(za))}" y="${coord(y(yb))}" width="${coord((zb - za) * scale)}" height="${coord((yb - ya) * scale)}" fill="#aa7149" opacity=".43" stroke="#e6b278" stroke-width=".35"/>`;
  };
  const section = study.cutGeometry.flatMap(({ id, segments }) =>
    segments.map(
      ([a, b]) =>
        `<path data-object="${id}" d="M${coord(x(a[0]))} ${coord(y(a[1]))}L${coord(x(b[0]))} ${coord(y(b[1]))}" stroke="#eac896" fill="none"/>`,
    ),
  );
  const trace = study.path.map(({ eye }) => `${coord(x(eye[0]))},${coord(x(eye[2]))}`).join(" ");
  const guide = 117 - (study.room.width * scale) / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="738" height="246" viewBox="0 0 738 246"><title>Comparative study drawings</title><rect width="100%" height="100%" fill="#121622"/><g transform="translate(6 10)"><text x="12" y="12" fill="#eac896">Plan</text>${study.plan.map(({ id, span }) => floorOutline(span, id)).join("")}<rect x="${guide}" y="32.4" width="${study.room.width * scale}" height="169.2" fill="#8ed9c5" opacity=".19"/><polyline points="${trace}" stroke="#8ed9c5" fill="none" stroke-dasharray="4 3"/></g><g transform="translate(252 10)"><text x="12" y="12" fill="#eac896">Section</text>${section.join("")}</g><g transform="translate(498 10)"><text x="12" y="12" fill="#eac896">Elevation</text>${study.elevation.map(elevationOutline).join("")}</g></svg>\n`;
}

function asset(
  name: string,
  parts: readonly Instance[],
  cameras: readonly Camera[],
  data: object,
  artifact = encodeGlb(parts, true),
) {
  writeFileSync(join(output, name + ".glb"), artifact.bytes);
  const manifest = {
    version: 1,
    revision,
    scope: "original-fictional-fixture",
    assetDigest: artifact.digest,
    cameras,
    lightRig: daylight,
    colorView: "Standard",
    shadowMode: "cycles-physical-lighting",
    geometry: {
      ids: parts.map(({ id }) => id),
      triangles: parts.reduce((n, item) => n + item.mesh.indices.length / 3, 0),
      vertices: parts.reduce((n, item) => n + item.mesh.positions.length, 0),
      potentialDraws: artifact.drawCalls,
      distinctMeshPayloads: artifact.meshCount,
      textureCount: artifact.textureCount,
      bytes: artifact.bytes.length,
      losses: artifact.losses,
    },
    ...data,
  };
  writeFileSync(join(output, name + ".json"), JSON.stringify(manifest, null, 2) + "\n");
}

for (const profile of Object.keys(PROFILES) as ProfileId[]) {
  const study = pavilion({
    version: 1,
    profile,
    bays: 3,
    openness: 0.58,
    light: 0.67,
    wind: 0.22,
    ornament: 0.38,
    curvature: 0.68,
    claim: "fictional-art-study",
  });
  const orbit = turntable(study.objects);
  const walk = study.path.map((v, i): Camera => ({
    id: `walk-${i}`,
    eye: v.eye,
    target: v.target,
    near: v.near,
    far: v.far,
    fov: 72,
  }));
  asset(
    profile,
    study.objects,
    [...orbit, ...walk],
    {
      control: study.control,
      sourceEvidence: study.sourceEvidence,
      footprint: study.footprint,
      lockedRoom: study.room,
      plan: study.plan,
      cutGeometry: study.cutGeometry,
      elevation: study.elevation,
      walk,
      orbitProof: orbit.map((pose) => cameraEvidence(study.objects, pose, 4 / 3)),
      openings: study.openings,
      expressiveSoundCues: study.expressiveCues,
    },
    study.glb,
  );
  writeFileSync(join(output, profile + "-drawings.svg"), drawings(study));
  if (profile === "parametric") {
    const cut = cutaway(study.objects, 0.86);
    asset("parametric-cutaway", cut.instances, orbit, {
      plane: cut.plane,
      omitted: cut.omitted,
      extraLosses: cut.losses,
    });
  }
}

const prompt = "Three translucent fins inside an open frame.";
const approved = approveBrief(
  {
    version: 1,
    revision: 1,
    source: sourceFor(prompt, "en", "typed"),
    features: [
      {
        field: "dimensions",
        value: 3,
        origin: "default",
        sourceSpan: null,
        confidence: "reviewed",
      },
      {
        field: "deliverables",
        value: ["scene3d"],
        origin: "default",
        sourceSpan: null,
        confidence: "reviewed",
      },
      {
        field: "subjectCount",
        value: 3,
        origin: "default",
        sourceSpan: null,
        confidence: "reviewed",
      },
    ],
    open: [],
  },
  1,
);
const approval = {
  size: [0.28, 1.15, 0.3],
  spacing: 0.52,
  clearance: 0.11,
  anchorSize: [2.4, 1.7, 0.64],
  anchorYaw: 0.53,
} as const;
const reviewed = sceneFromBrief(approved, spatialWords(prompt), approval);
const delivered = deliverScene(reviewed.scene);
if (delivered.status === "blocked")
  throw new Error(`fixture-scene-blocked: ${delivered.violations.join(",")}`);
asset(
  "framed-fins",
  delivered.instances,
  delivered.cameras,
  {
    prompt,
    approval,
    scene: reviewed.scene,
    cameraProof: delivered.cameraTests,
    parameters: delivered.parameters,
    views: delivered.readback.views.map(({ view, counts }) => ({
      view,
      counts: Object.fromEntries(counts),
    })),
  },
  delivered.glb,
);
const files = Object.fromEntries(
  readdirSync(output)
    .sort()
    .map((name) => [
      name,
      "sha256:" +
        createHash("sha256")
          .update(readFileSync(join(output, name)))
          .digest("hex"),
    ]),
);
writeFileSync(
  join(output, "studies.json"),
  JSON.stringify(
    {
      version: 1,
      evidenceClass: "synthetic",
      revision,
      assets: files,
      runtime: process.version,
      elapsedMs: performance.now() - start,
      maxRssKiB: process.resourceUsage().maxRSS,
    },
    null,
    2,
  ) + "\n",
);
