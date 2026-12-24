import type { BrowserLab } from "./lab.ts";
import { pixelAt } from "./png.ts";

/**
 * Chromium options that offer WebGPU on SwiftShader. The Vulkan and ANGLE options are
 * needed as well: without them the device works and the canvas silently stays empty.
 */
export const SOFTWARE_WEBGPU_ARGS: readonly string[] = [
  "--enable-unsafe-webgpu",
  "--use-webgpu-adapter=swiftshader",
  "--enable-features=Vulkan",
  "--use-vulkan=swiftshader",
  "--use-angle=swiftshader",
];

export interface WebGpuSupport {
  outcome: "available" | "unsupported" | "blocked";
  reason: string | null;
  adapter: { vendor: string; architecture: string; isFallback: boolean } | null;
  features: string[];
}

const PAGE = `<!doctype html><style>body{margin:0}canvas{display:block}</style>
<canvas id="c" width="16" height="16"></canvas><script>
window.probe = (async () => {
  if (!navigator.gpu) return { reason: "webgpu_not_exposed" };
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) return { reason: "webgpu_adapter_unavailable" };
  const device = await adapter.requestDevice();
  const context = document.getElementById("c").getContext("webgpu");
  context.configure({ device, format: navigator.gpu.getPreferredCanvasFormat() });
  const encoder = device.createCommandEncoder();
  encoder.beginRenderPass({ colorAttachments: [{ view: context.getCurrentTexture().createView(),
    loadOp: "clear", storeOp: "store", clearValue: [1, 0.2, 0, 1] }] }).end();
  device.queue.submit([encoder.finish()]);
  await device.queue.onSubmittedWorkDone();
  const { vendor, architecture, isFallbackAdapter } = adapter.info;
  return { reason: null, adapter: { vendor, architecture, isFallback: Boolean(isFallbackAdapter) },
    features: [...adapter.features].sort() };
})();
</script>`;

/** Is WebGPU offered, and does what it draws reach the screen? */
export async function probeWebGpu(lab: BrowserLab): Promise<WebGpuSupport> {
  const page = await lab.open({
    files: new Map([["index.html", new TextEncoder().encode(PAGE)]]),
    width: 16,
    height: 16,
  });
  try {
    const seen = await page.page.evaluate<Partial<WebGpuSupport> & Pick<WebGpuSupport, "reason">>(
      "window.probe",
    );
    const found = { adapter: seen.adapter ?? null, features: seen.features ?? [] };
    if (seen.reason !== null) return { outcome: "unsupported", reason: seen.reason, ...found };
    const shown = pixelAt(await page.capture(), 8, 8).join() === "255,51,0,255";
    return shown
      ? { outcome: "available", reason: null, ...found }
      : { outcome: "blocked", reason: "webgpu_canvas_not_shown", ...found };
  } finally {
    await page.close();
  }
}
