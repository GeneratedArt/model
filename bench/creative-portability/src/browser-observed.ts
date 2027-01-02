import { rasterDigest } from "../../../packages/artwork-manifest/src/index.ts";
import { sha256 } from "../../../packages/contracts/src/index.ts";
import { frameGeometry, rasterReference } from "../../../packages/visual-program/src/reference.ts";
import { BrowserLab, SOFTWARE_WEBGPU_ARGS } from "../../browser/src/index.ts";
import { p5Library } from "../../p5/src/works.ts";
import { sceneFiles, sceneManifest } from "../../three/src/scenes.ts";
import { PORT_FIXTURES, REPLAY } from "../test/fixtures.ts";
import { compareBrowserRaster } from "./raster-port.ts";
import { routeCreativeWork } from "./route.ts";

// The browser opens only routed repository fixtures with the locked offline p5 distribution.
if (process.argv.length !== 2) throw new Error("fixed_browser_cohort_only");

const lab = await BrowserLab.launch({ args: [...SOFTWARE_WEBGPU_ARGS] });
if ("outcome" in lab) {
  console.log(JSON.stringify({ status: "unavailable", reason: lab.reason }));
  process.exitCode = 1;
} else {
  try {
    const source = Buffer.from(p5Library("1.11.13")).toString("utf8");
    const digest = sha256(source);
    const assets = sceneFiles("transforms");
    const approved = sceneManifest("transforms").bundle.files;
    const vendor = (path: string) => {
      const source = Buffer.from(assets.get(path) ?? []).toString("utf8");
      const digest = sha256(source);
      if (approved.find((entry) => entry.path === path)?.digest !== digest)
        throw new Error("three_fixture_library_mismatch");
      return { source, digest };
    };
    const three = vendor("vendor/three.module.js");
    const threeCore = vendor("vendor/three.core.js");
    const cases = [];
    for (const [id, program] of Object.entries(PORT_FIXTURES)) {
      const prepared = routeCreativeWork(
        { kind: "sketch", program },
        {
          outputs: ["canvas"],
          effects: ["geometry"],
          requiredLanguage: "javascript",
          preferredLanguage: null,
          requiredHost: "browser",
          requireOffline: true,
          minimumStage: "generated",
          allowSynthetic: false,
          workload: id,
          maxLatencyP95Ms: null,
        },
        {
          id: "sandboxed-browser-portability",
          availableMiB: null,
          offline: true,
          hosts: ["browser"],
          devices: ["cpu", "webgl2"],
          installed: ["canvas", "p5", "three"],
          qualified: [],
          licenseApproved: ["canvas", "p5", "three"],
          evidence: [],
        },
        {
          libraries: { p5: { source, digest }, three },
          threeCore,
          allowedLosses: ["polygonal_circle_edges"],
          reviewLibrary: (target, version, candidate) =>
            (target === "p5" && version === "p5-1.11.13" && candidate === digest) ||
            (target === "three" &&
              version === "three-0.188.0" &&
              [three.digest, threeCore.digest].includes(candidate)),
        },
      );
      const { width, height } = program;
      // Three.js is observed on the opaque curve; its reference compositing lanes are separate.
      const backends =
        id === "curve-endpoints"
          ? (["canvas", "p5", "three"] as const)
          : (["canvas", "p5"] as const);
      for (const backend of backends) {
        const bundle = prepared.generated.find(({ id: profile }) => profile === backend);
        if (!bundle || bundle.requires.length) throw new Error("missing_fixture_bundle");
        const page = await lab.open({
          files: new Map(
            Object.entries(bundle.files).map(([name, text]) => [name, Buffer.from(text)]),
          ),
          width: width + 32,
          height: height + 72,
          entrypoint: bundle.entrypoint,
          ...(backend === "p5" ? { libraries: ["vendor/p5.js"] } : {}),
          ...(backend === "three"
            ? {
                libraries: ["vendor/three.mjs", "vendor/three.core.js"],
                idFunctions: ["generateUUID"],
              }
            : {}),
        });
        try {
          await page.openInput();
          const comparisons = [];
          let adapter: string | null = null;
          for (const { frame, pointer } of REPLAY) {
            const observed = await page.page.evaluate<{
              width: number;
              height: number;
              rgba: number[];
              adapter: string | null;
            }>(`(() => {
              const { frame, pointer } = ${JSON.stringify({ frame, pointer })};
              const canvas = document.querySelector("canvas");
              const scrubber = document.querySelector("#frame");
              if (!canvas || !scrubber) throw new Error("missing_canvas_fixture");
              const bounds = canvas.getBoundingClientRect();
              canvas.dispatchEvent(new PointerEvent("pointermove", {
                clientX: bounds.left + bounds.width * pointer.x,
                clientY: bounds.top + bounds.height * pointer.y,
              }));
              scrubber.value = String(frame);
              scrubber.dispatchEvent(new Event("input"));
              const { width, height } = canvas;
              if (${backend === "three"}) {
                const gl = canvas.getContext("webgl2");
                const raw = new Uint8Array(width * height * 4);
                gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, raw);
                const rgba = new Uint8Array(raw.length);
                for (let y = 0; y < height; y++) {
                  const row = (height - 1 - y) * width * 4;
                  rgba.set(raw.subarray(row, row + width * 4), y * width * 4);
                }
                const debug = gl.getExtension("WEBGL_debug_renderer_info");
                return { width, height, rgba: Array.from(rgba), adapter: debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : null };
              }
              const pixels = canvas.getContext("2d").getImageData(0, 0, width, height);
              return { width, height, rgba: Array.from(pixels.data), adapter: null };
            })()`);
            adapter = observed.adapter;
            if (observed.width !== width || observed.height !== height)
              throw new Error("viewport_drift");
            const reference = rasterReference(program, frame, pointer);
            const { marks } = frameGeometry(program, frame, pointer);
            const rgba = Uint8Array.from(observed.rgba);
            comparisons.push({
              frame,
              pixels: rasterDigest(width, height, rgba),
              ...compareBrowserRaster(reference, rgba, program.background, marks),
            });
          }
          cases.push({
            id,
            backend,
            source: bundle.digest,
            comparisons,
            environment: lab.environment(backend === "three" ? "webgl2" : "canvas2d", adapter),
            errors: page.errors,
            external: await page.externalInputs(),
          });
        } finally {
          await page.close();
        }
      }
    }
    const matched = cases.every(
      ({ comparisons, errors, external }) =>
        errors.length === 0 && external.length === 0 && comparisons.every((test) => test.matched),
    );
    console.log(
      JSON.stringify(
        { version: 1, evidenceClass: "synthetic", browser: lab.version, matched, cases },
        null,
        2,
      ),
    );
    if (!matched) process.exitCode = 1;
  } finally {
    await lab.close();
  }
}
