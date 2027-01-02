import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { renderStudy, verifyStudy } from "../../../labs/dimensional-studies/src/index.ts";
import { isPlainObject, structuredDigest } from "../../../packages/contracts/src/index.ts";
import { type SyntheticInputBinding } from "../../../packages/art-output-plans/src/workflow.ts";

export const SYNTHETIC_SENSOR = Object.freeze([1, 3, 5, 3, 1, 2, 4, 2]);

export function readSensorBinding() {
  const script = fileURLToPath(new URL("./sensor_fixture.py", import.meta.url));
  const result = spawnSync("python3", ["-I", "-B", script], {
    input: JSON.stringify(SYNTHETIC_SENSOR),
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: 15000,
  });
  if (result.status !== 0)
    return {
      status: "blocked" as const,
      verified: false,
      reason:
        result.error && "code" in result.error && result.error.code === "ENOENT"
          ? "mapping_runtime_unavailable"
          : "mapping_worker_failed",
    };
  const invalid = { status: "blocked" as const, verified: false, reason: "invalid_mapping_trace" };
  let mapping: unknown;
  try {
    mapping = JSON.parse(result.stdout);
  } catch {
    return invalid;
  }
  if (!isPlainObject(mapping) || !Array.isArray(mapping["phase"])) return invalid;
  const phase: readonly unknown[] = mapping["phase"];
  const values = phase.map((point, index) => {
    if (!isPlainObject(point) || !Array.isArray(point["sample"])) return NaN;
    const sample: readonly unknown[] = point["sample"];
    return typeof point["value"] === "number" && sample.length === 1 && sample[0] === index
      ? point["value"]
      : NaN;
  });
  if (
    values.length !== SYNTHETIC_SENSOR.length ||
    values.some((value) => !Number.isFinite(value) || value < 0 || value > 1)
  ) {
    return invalid;
  }
  const seed = values.reduce((n, value, index) => n + Math.round(1000 * value) * (index + 1), 0);
  const binding: SyntheticInputBinding = {
    kind: "synthetic_sensor",
    mappingDigest: structuredDigest("concept-studio/v1/sensor-mapping", mapping),
    seed,
  };
  return { status: "mapped" as const, binding };
}

export function mappedSensorStudy() {
  const input = readSensorBinding();
  if (input.status !== "mapped") return input;
  const { seed, mappingDigest } = input.binding;
  const study = renderStudy("ink", seed);
  return {
    status: "rendered" as const,
    verified: verifyStudy(study),
    evidenceClass: "synthetic",
    source: "built-in-synthetic-wave",
    mappingDigest,
    seed,
    receipt: study.receipt,
  };
}
