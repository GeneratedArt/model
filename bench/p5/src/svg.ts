export interface ViewBox {
  x: number;
  y: number;
  width: number;
  height: number;
}
type Side = "Min" | "Mid" | "Max";
export type PreserveAspectRatio =
  "none" | `x${Side}Y${Side}` | `x${Side}Y${Side} ${"meet" | "slice"}`;

const SHARE: Record<Side, number> = { Min: 0, Mid: 0.5, Max: 1 };

/**
 * The map from viewBox units to viewport pixels, from the SVG 2 "equivalent transform"
 * rules. Computed here so that the browser's own answer can be checked against it.
 */
export function viewBoxTransform(
  box: ViewBox,
  viewport: { width: number; height: number },
  aspect: PreserveAspectRatio = "xMidYMid meet",
): { scaleX: number; scaleY: number; translateX: number; translateY: number } {
  if (!(box.width > 0 && box.height > 0)) {
    throw new RangeError("an empty viewBox draws nothing and has no transform");
  }
  let scaleX = viewport.width / box.width;
  let scaleY = viewport.height / box.height;
  let alignX = 0;
  let alignY = 0;
  if (aspect !== "none") {
    const uniform = aspect.endsWith("slice") ? Math.max(scaleX, scaleY) : Math.min(scaleX, scaleY);
    scaleX = scaleY = uniform;
    alignX = SHARE[aspect.slice(1, 4) as Side];
    alignY = SHARE[aspect.slice(5, 8) as Side];
  }
  return {
    scaleX,
    scaleY,
    translateX: (viewport.width - box.width * scaleX) * alignX - box.x * scaleX,
    translateY: (viewport.height - box.height * scaleY) * alignY - box.y * scaleY,
  };
}
