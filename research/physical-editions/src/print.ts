import { structuredDigest } from "@generatedart/contracts";
import { digest, type Infer, int, label, num, obj } from "@generatedart/evaluation-protocol";

const crop = obj({ x: int(0), y: int(0), width: int(1), height: int(1) });

/** The exact file and framing an artist approved. Changing any field makes another master. */
export const master = obj({
  imageDigest: digest,
  widthPx: int(1, 200_000),
  heightPx: int(1, 200_000),
  /** Embedded ICC profile. A name alone does not identify a profile. */
  iccProfile: obj({ name: label, digest }),
  crop,
});
export const printSpec = obj({
  widthIn: num(0.1, 1000),
  heightIn: num(0.1, 1000),
  minDpi: int(1, 10_000),
  iccProfileDigest: digest,
  crop,
});
export type Master = Infer<typeof master>;
export type PrintSpec = Infer<typeof printSpec>;

export const masterDigest = (m: Master) =>
  structuredDigest("synthetic-print-master/v1", master.check(m, ""));

/** Largest accepted difference between the two axes, as a share. */
const MAX_STRETCH = 0.005;

export interface PrintCheck {
  /** `ready` describes the file and the specification. No printed sample is judged here. */
  status: "ready" | "blocked";
  dpi: { x: number; y: number };
  problems: string[];
  sample: "not_produced";
}

export function checkPrint(m: Master, spec: PrintSpec): PrintCheck {
  master.check(m, "/master");
  printSpec.check(spec, "/spec");
  const problems: string[] = [];
  const c = m.crop;
  if (c.x + c.width > m.widthPx || c.y + c.height > m.heightPx)
    problems.push("crop_outside_master");
  if ((["x", "y", "width", "height"] as const).some((k) => c[k] !== spec.crop[k])) {
    problems.push("crop_not_approved");
  }
  if (spec.iccProfileDigest !== m.iccProfile.digest) problems.push("color_profile_not_approved");
  const dpi = { x: spec.crop.width / spec.widthIn, y: spec.crop.height / spec.heightIn };
  if (Math.min(dpi.x, dpi.y) < spec.minDpi) problems.push("resolution_too_low");
  if (Math.abs(dpi.x / dpi.y - 1) > MAX_STRETCH) problems.push("image_would_be_stretched");
  return {
    status: problems.length === 0 ? "ready" : "blocked",
    dpi,
    problems,
    sample: "not_produced",
  };
}
