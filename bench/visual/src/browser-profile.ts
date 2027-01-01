import { linearToSrgb } from "../../../knowledge/creative/src/examples/graphics.ts";
import { toWorkingRgb } from "../../../packages/field-colour/src/palette.ts";
import type { BrowserLab } from "../../browser/src/index.ts";

/** Probe canvas colour conversion and keep the result separate from display hardware. */
export async function inspectCanvasProfile(lab: BrowserLab) {
  const page = await lab.open({
    files: new Map([
      ["index.html", new TextEncoder().encode("<!doctype html><meta charset=utf-8>")],
    ]),
    width: 8,
    height: 8,
    clock: "real",
  });
  const expectedP3 = [204, 51, 26, 255];
  const srgb = toWorkingRgb([0.8, 0.2, 26 / 255], "display-p3").map((v) =>
    Math.round(linearToSrgb(Math.max(0, Math.min(1, v))) * 255),
  );
  try {
    const seen = await page.page.evaluate<{ wide: number[]; converted: number[] } | null>(`(() => {
      const canvas=document.createElement("canvas");
      canvas.width=1;canvas.height=1;
      const ctx=canvas.getContext("2d",{colorSpace:"display-p3"});
      if(ctx?.getContextAttributes().colorSpace!=="display-p3") return null;
      ctx.fillStyle="color(display-p3 0.8 0.2 0.10196078431372549)";
      ctx.fillRect(0,0,1,1);
      return {
        wide:Array.from(ctx.getImageData(0,0,1,1,{colorSpace:"display-p3"}).data),
        converted:Array.from(ctx.getImageData(0,0,1,1,{colorSpace:"srgb"}).data),
      };
    })()`);
    if (seen === null) return { status: "unsupported" as const, reason: "no_display_p3_canvas" };
    const close = (values: number[], expected: number[]) =>
      values.length === 4 && values.every((v, i) => Math.abs(v - (expected[i] ?? NaN)) <= 2);
    return {
      status:
        close(seen.wide, expectedP3) && close(seen.converted, [...srgb, 255])
          ? ("matched" as const)
          : ("drift" as const),
      ...seen,
      expectedP3,
      expectedSrgb: [...srgb, 255],
      browser: lab.version,
      physicalOutput: false,
      external: await page.externalInputs(),
      evidenceClass: "synthetic" as const,
    };
  } finally {
    await page.close();
  }
}
