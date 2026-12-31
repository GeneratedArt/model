import { rasterDigest } from "@generatedart/artwork-manifest";
import { type BrowserLab, type Raster } from "@generatedart/bench-browser";
import { p5Library } from "./works.ts";

const WIDTH = 18,
  HEIGHT = 12;
export const pixelStyles = ["canvas", "p5", "svg"] as const;
type Style = (typeof pixelStyles)[number];
const rgba = (x: number, y: number): readonly [number, number, number, number] =>
  x >= 11 && y >= 2 && y <= 7
    ? [164, 90, 45, 255]
    : y < 5
      ? [23, 140, 110, 255]
      : [51, 74, 151, 255];
export function pixelOracle(density: 1 | 2): Raster {
  const width = WIDTH * density,
    height = HEIGHT * density;
  const bytes = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      bytes.set(rgba(Math.floor(x / density), Math.floor(y / density)), 4 * (y * width + x));
  return { width, height, rgba: bytes };
}
export function geometry() {
  return {
    viewBox: [0, 0, WIDTH, HEIGHT],
    bounds: [
      [0, 0, WIDTH, 5],
      [0, 5, WIDTH, HEIGHT - 5],
      [11, 2, 7, 6],
    ],
    units: "user-unit",
  };
}
const vector = `<svg width="18" height="12" viewBox="0 0 18 12" xmlns="http://www.w3.org/2000/svg"><rect width="18" height="5" fill="#178c6e"/><rect y="5" width="18" height="7" fill="#334a97"/><rect x="11" y="2" width="7" height="6" fill="#a45a2d"/></svg>`;
const JS = `
window.drawTiles = function(bytes, w, h, dpr, fault) {
  for(let row=0;row<h;row++)for(let col=0;col<w;col++) {
    const x=Math.floor(col/dpr),y=Math.floor(row/dpr);
    const offset=4*(row*(fault?w-1:w)+col);
    const paint=x>=11&&y>=2&&y<=7?[164,90,45,255]:y<5?[23,140,110,255]:[51,74,151,255];
    bytes.set(paint,offset);
  }
};
`;
export async function inspectPixels(
  lab: BrowserLab,
  style: Style,
  density: 1 | 2,
  fault: "stride" | null = null,
) {
  if (!pixelStyles.includes(style) || ![1, 2].includes(density))
    throw new Error("invalid_pixel_fixture");
  const files = new Map<string, Uint8Array>();
  let sketch: string;
  if (style === "p5") {
    files.set("vendor/p5.min.js", p5Library("1.11.13"));
    sketch = `<script src="vendor/p5.min.js"></script><script>${JS}
      function setup(){
        createCanvas(18,12);pixelDensity(${density});noLoop();
        randomSeed(77);noiseSeed(13);loadPixels();
        drawTiles(pixels,18*${density},12*${density},${density},${fault !== null});
        updatePixels();
        window.facts={density:pixelDensity(),width,height,random:random(),noise:noise(1.25)};
      }</script>`;
  } else if (style === "canvas") {
    sketch = `<canvas width="${WIDTH * density}" height="${HEIGHT * density}" style="width:18px;height:12px"></canvas><script>${JS}
      const node=document.querySelector("canvas"),ctx=node.getContext("2d");
      const image=ctx.createImageData(node.width,node.height);
      drawTiles(image.data,node.width,node.height,${density},${fault !== null});
      ctx.putImageData(image,0,0);
      window.facts={density:${density},width:18,height:12,random:null,noise:null};</script>`;
  } else {
    sketch =
      vector +
      `<script>window.facts={density:${density},width:18,height:12,random:null,noise:null};</script>`;
  }
  files.set(
    "index.html",
    new TextEncoder().encode(
      `<!doctype html><meta charset=utf-8><style>body{margin:0}canvas,svg{display:block}</style>${sketch}`,
    ),
  );
  const page = await lab.open({
    files,
    width: WIDTH,
    height: HEIGHT,
    devicePixelRatio: density,
    libraries: style === "p5" ? ["vendor/p5.min.js"] : [],
  });
  try {
    await page.toFrame(1);
    const facts = await page.page.evaluate<{
      density: number;
      width: number;
      height: number;
      random: number | null;
      noise: number | null;
    } | null>("window.facts ?? null");
    const seen = await page.capture(),
      expected = pixelOracle(density);
    const vectorFacts =
      style === "svg"
        ? await page.page.evaluate<ReturnType<typeof geometry>>(`(() => {
      const svg=document.querySelector("svg"), view=svg.viewBox.baseVal;
      return {viewBox:[view.x,view.y,view.width,view.height],
        bounds:[...svg.querySelectorAll("rect")].map((rect)=>{const b=rect.getBBox();return [b.x,b.y,b.width,b.height];}),units:"user-unit"};
    })()`)
        : null;
    return {
      style,
      density,
      facts,
      width: seen.width,
      height: seen.height,
      expected: rasterDigest(expected.width, expected.height, expected.rgba),
      actual: seen.digest,
      geometry: vectorFacts,
      inputs: await page.externalInputs(),
      errors: page.errors,
    };
  } finally {
    await page.close();
  }
}

export async function inspectP5Auxiliary(lab: BrowserLab) {
  const script = `
    function setup(){
      window.fixtureStage="webgl-canvas";
      createCanvas(32,24,WEBGL);pixelDensity(1);noLoop();
      window.fixtureStage="webgl-draw";
      background(12,21,32);noStroke();fill(240,100,80);rect(-12,-8,6,6);
      window.fixtureStage="generated-image";
      const sprite=createImage(2,1);sprite.loadPixels();
      [80,160,40,128,20,45,200,0].forEach((value,i)=>sprite.pixels[i]=value);sprite.updatePixels();
      window.fixtureStage="offscreen-composite";
      const sheet=document.createElement("canvas");sheet.width=2;sheet.height=1;
      const ctx=sheet.getContext("2d");ctx.drawImage(sprite.canvas,0,0);
      const alpha=Array.from(ctx.getImageData(0,0,2,1).data);
      window.fixtureStage="adapter";
      const gl=drawingContext,ext=gl.getExtension("WEBGL_debug_renderer_info");
      window.facts={alpha,adapter:ext?gl.getParameter(ext.UNMASKED_RENDERER_WEBGL):null};
      window.touchProof=()=>{
        const host=document.querySelector("canvas");
        const traces=[];
        for(const type of ["touchstart","touchcancel"])host.addEventListener(type,(event)=>traces.push([event.type,event.touches.length,event.isTrusted]),{once:true});
        const one={identifier:1,target:host,clientX:0,clientY:2};
        const two={identifier:2,target:host,clientX:5,clientY:8};
        for(const [type,active] of [["touchstart",[one,two]],["touchcancel",[]]]) {
          const event=new Event(type,{bubbles:true,cancelable:true});
          Object.defineProperties(event,{touches:{value:active},changedTouches:{value:[one,two]}});
          host.dispatchEvent(event);
        }
        return traces;
      };

    }`;
  const files = new Map([
    [
      "index.html",
      new TextEncoder().encode(
        `<!doctype html><meta charset=utf-8><style>body{margin:0}canvas{display:block}</style><script src=vendor/p5.min.js></script><script>${script}</script>`,
      ),
    ],
    ["vendor/p5.min.js", p5Library("1.11.13")],
  ]);
  const page = await lab.open({ files, width: 32, height: 24, libraries: ["vendor/p5.min.js"] });
  try {
    await page.toFrame(1);
    const facts = await page.page.evaluate<{
      alpha: number[];
      adapter: string | null;
    } | null>("window.facts ?? null");
    if (facts === null)
      throw new Error(
        "p5_fixture_setup: " +
          (await page.page.evaluate<string>("String(window.fixtureStage)")) +
          " " +
          page.errors.join(" | "),
      );
    await page.openInput();
    const traces = await page.page.evaluate<[string, number, boolean][]>("window.touchProof()");
    const result = await page.capture();
    const marked = 4 * (7 * 32 + 6);
    const control = 4 * (17 * 32 + 6);
    return {
      ...facts,
      traces,
      mark: [...result.rgba.subarray(marked, marked + 4)],
      control: [...result.rgba.subarray(control, control + 4)],
      inputs: await page.externalInputs(),
      errors: page.errors,
    };
  } finally {
    await page.close();
  }
}
