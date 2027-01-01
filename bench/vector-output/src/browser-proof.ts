import { rasterDigest } from "../../../packages/artwork-manifest/src/index.ts";
import { decodePng, type BrowserLab } from "../../browser/src/index.ts";
import { exportComposition, type Composition } from "./composition.ts";

export const GOLDEN_COMPOSITION: Composition = {
  version: 1,
  margin: 2,
  density: 2,
  rhythm: 2,
  hierarchy: 2,
  balance: -2,
  symmetry: "offset",
  palette: ["#172138", "#498987", "#f2ac45"],
};

/** Hand-authored locked reference for the fixed artwork; only the declared raster scale varies. */
export function goldenRaster(dpi: 96 | 240 | 600) {
  const height = (dpi * 2) / 3,
    scale = dpi / 24;
  const rgba = new Uint8Array(dpi * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < dpi; x++) {
      const band =
        (x >= 2 * scale &&
          x < 22 * scale &&
          ((y >= 2 * scale && y < 3 * scale) || (y >= 13 * scale && y < 14 * scale))) ||
        (x >= 3 * scale &&
          x < 21 * scale &&
          ((y >= 4 * scale && y < 5 * scale) || (y >= 11 * scale && y < 12 * scale)));
      const focus = x >= 6 * scale && x < 14 * scale && y >= 7 * scale && y < 9 * scale;
      rgba.set(
        focus ? [242, 172, 69, 255] : band ? [73, 137, 135, 255] : [23, 33, 56, 255],
        (y * dpi + x) * 4,
      );
    }
  }
  return { width: dpi, height, rgba };
}
export async function inspectComposition(
  lab: BrowserLab,
  dpi: 96 | 240 | 600,
  mode: "raster" | "screen" = "raster",
) {
  if (![96, 240, 600].includes(dpi)) throw new Error("unsupported_composition_proof_dpi");
  const artifact = exportComposition(GOLDEN_COMPOSITION);
  const oracle = goldenRaster(dpi);
  const height = oracle.height;
  const files = new Map([
    [
      "index.html",
      new TextEncoder().encode(
        '<!doctype html><meta charset="utf-8"><style>body{margin:0}svg{display:block;width:100vw;height:100vh}</style>' +
          artifact.svg,
      ),
    ],
  ]);
  const page = await lab.open({ files, width: dpi, height, devicePixelRatio: 1, clock: "real" });
  try {
    const expected = rasterDigest(oracle.width, oracle.height, oracle.rgba);
    const measured = await page.page.evaluate<[number, number, number, number]>(`(() => {
      const b=document.getElementById("focal-mark").getBBox();return [b.x,b.y,b.width,b.height];
    })()`);
    const exportFacts = {
      dpi,
      geometry: artifact.geometry,
      svg: artifact.artifact,
      expected,
      focalBounds: measured,
      browser: lab.version,
      mode,
      evidenceClass: "synthetic" as const,
    };
    let actual;
    if (mode === "screen") {
      try {
        actual = await page.capture();
      } catch (error) {
        if (!(error instanceof Error) || error.name !== "TimeoutError") throw error;
        return {
          ...exportFacts,
          status: "blocked" as const,
          reason: "screen_capture_timeout",
          exact: null,
          actual: null,
          width: null,
          height: null,
          external: await page.externalInputs(),
        };
      }
    } else {
      const encoded = await page.page.evaluate<string>(`(async () => {
        const node=document.querySelector("svg").cloneNode(true);
        node.setAttribute("width","${dpi}");
        node.setAttribute("height","${height}");
        const image=new Image();
        image.src="data:image/svg+xml;charset=utf-8,"+encodeURIComponent(new XMLSerializer().serializeToString(node));
        await image.decode();
        const canvas=document.createElement("canvas");
        canvas.width=${dpi}; canvas.height=${height};
        canvas.getContext("2d").drawImage(image,0,0);
        return canvas.toDataURL("image/png");
      })()`);
      const prefix = "data:image/png;base64,";
      if (!encoded.startsWith(prefix) || encoded.length > 2_000_000)
        throw new Error("invalid_vector_readback");
      actual = decodePng(Buffer.from(encoded.slice(prefix.length), "base64"));
    }
    const digest = rasterDigest(actual.width, actual.height, actual.rgba);
    const exact = expected === digest && measured.join("/") === "6/7/8/2";
    return {
      ...exportFacts,
      status: exact ? ("matched" as const) : ("drift" as const),
      actual: digest,
      width: actual.width,
      height: actual.height,
      exact,
      external: await page.externalInputs(),
    };
  } finally {
    await page.close();
  }
}
