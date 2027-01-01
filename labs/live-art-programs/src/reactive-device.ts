import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { adapterClass, BrowserLab, encodePng } from "../../../bench/browser/src/index.ts";
import {
  comparePixels,
  controlsAt,
  FRAGMENT,
  parseTrack,
  TILE,
  type Uniforms,
} from "./reactive.ts";
import { defaultScore, sampleForFrame } from "./score.ts";

// Installed only in a local, network-isolated BrowserLab with the Chromium sandbox enabled.
const PAGE = String.raw`
window.reactiveFrame = ({width,height,fragment,values}) => {
  const canvas = document.createElement("canvas");
  canvas.width = width; canvas.height = height;
  const gl = canvas.getContext("webgl2", {antialias:false, alpha:false, preserveDrawingBuffer:true});
  if (!gl) return {outcome:"blocked", reason:"webgl2-unavailable"};
  const debug = gl.getExtension("WEBGL_debug_renderer_info");
  const adapter = debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : null;
  const compile = (type, source) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(shader));
    return shader;
  };
  const program = gl.createProgram();
  gl.attachShader(program, compile(gl.VERTEX_SHADER, "#version 300 es\nvoid main(){ vec2 p=vec2(float((gl_VertexID<<1)&2),float(gl_VertexID&2)); gl_Position=vec4(p*2.0-1.0,0.0,1.0); }"));
  gl.attachShader(program, compile(gl.FRAGMENT_SHADER, fragment));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw Error(gl.getProgramInfoLog(program));
  gl.useProgram(program);
  gl.bindVertexArray(gl.createVertexArray());
  gl.disable(gl.DITHER);
  gl.uniform2f(gl.getUniformLocation(program, "tile"), width, height);
  gl.uniform1f(gl.getUniformLocation(program, "phase"), values.phase);
  gl.uniform1f(gl.getUniformLocation(program, "energy"), values.energy);
  gl.uniform3fv(gl.getUniformLocation(program, "bands"), values.color);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  const raster = new Uint8Array(width*height*4);
  gl.readPixels(0,0,width,height,gl.RGBA,gl.UNSIGNED_BYTE,raster);
  if (gl.getError() !== gl.NO_ERROR) throw Error("reactive-webgl-error");
  return {outcome:"observed", adapter, pixels:[...raster]};
};`;

type Proof =
  | { outcome: "observed"; adapter: string | null; pixels: number[] }
  | { outcome: "blocked"; reason: string };

export async function renderReactiveEvidence(input: unknown, folder?: string) {
  const track = parseTrack(input);
  const score = { ...defaultScore(), sampleRate: track.sampleRate, frames: track.frames };
  const lab = await BrowserLab.launch({
    args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"],
  });
  if (!(lab instanceof BrowserLab)) return lab;
  try {
    const page = await lab.open({
      files: new Map([["index.html", new TextEncoder().encode("<!doctype html><body></body>")]]),
      width: TILE[0],
      height: TILE[1],
      clock: "real",
      headScript: PAGE,
    });
    try {
      const lastComplete = Math.floor(
        ((track.frames - 1) * score.fps[0]) / (track.sampleRate * score.fps[1]),
      );
      const first = Math.min(9, lastComplete);
      const later = Math.min(47, lastComplete);
      if (first < 1 || later <= first) throw new Error("reactive_fixture_duration");
      const requests = [
        [0, true],
        [first, false],
        [later, false],
        [later, false],
      ] as const;
      const observations = [];
      for (const [i, [frame, still]] of requests.entries()) {
        const sample = sampleForFrame(frame, score);
        const values: Uniforms = controlsAt(track, sample, still);
        const job = { width: TILE[0], height: TILE[1], fragment: FRAGMENT, values };
        const report = await page.page.evaluate<Proof>(`reactiveFrame(${JSON.stringify(job)})`);
        if (report.outcome === "blocked") return report;
        const hash = createHash("sha256").update(Uint8Array.from(report.pixels)).digest("hex");
        const comparison = comparePixels(report.pixels, values);
        if (folder) {
          const rgba = Uint8Array.from(
            Array.from({ length: TILE[1] }, (_, y) =>
              report.pixels.slice((TILE[1] - y - 1) * TILE[0] * 4, (TILE[1] - y) * TILE[0] * 4),
            ).flat(),
          );
          writeFileSync(
            join(folder, `shader-${i}.png`),
            encodePng({ width: TILE[0], height: TILE[1], rgba }),
          );
        }
        observations.push({
          frame,
          sample,
          values,
          still,
          adapter: report.adapter,
          comparison,
          adapterClass: adapterClass(report.adapter),
          digest: `sha256:${hash}`,
        });
      }
      return {
        outcome: "observed" as const,
        evidenceClass: "synthetic",
        browser: lab.version,
        observations,
        source: "authored-reactive-glsl",
        flashAssessment: "independent-review-required",
      };
    } finally {
      await page.close();
    }
  } finally {
    await lab.close();
  }
}

if (import.meta.main) {
  const [file, folder] = process.argv.slice(2);
  if (!file || !folder || statSync(file).size > 1_000_000)
    throw new Error("expected_track_and_fresh_output");
  const track: unknown = JSON.parse(readFileSync(file, "utf8"));
  parseTrack(track);
  mkdirSync(folder);
  const result = await renderReactiveEvidence(track, folder);
  writeFileSync(join(folder, "shader-evidence.json"), JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify(result));
  if (result.outcome === "blocked") process.exitCode = 3;
  else if (result.observations.some(({ comparison }) => comparison.status !== "match"))
    process.exitCode = 1;
}
