import { composite } from "../../../packages/field-colour/src/palette.ts";

export function transferDecision(background: readonly [number, number, number], alpha: number) {
  const source = [1, 1, 1, alpha] as const,
    dest = [...background, 1] as const;
  const linear = composite(source, dest, "linear-light");
  const encoded = composite(source, dest, "encoded-compatibility");
  return {
    linear,
    encoded,
    encodedQuantization: "nearest-8bit",
    observedClassicHalfWhite: "127 sample with one-code quantization tolerance",
    changeRequiresDecision: linear.some((channel, i) => Math.abs(channel - (encoded[i] ?? 0)) > 1),
  };
}
