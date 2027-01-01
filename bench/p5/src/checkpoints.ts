import { rasterDigest } from "@generatedart/artwork-manifest";
import { type BrowserLab, type Raster } from "@generatedart/bench-browser";
import { pixelStyles } from "./pixels.ts";
import { p5Library, traceDigest, type TraceEvent } from "./works.ts";

const WIDTH = 24,
  HEIGHT = 16;
export const CHECKPOINTS = [0, 1, 2, 3, 4] as const;
const TRACE: readonly TraceEvent[] = [
  { frame: 1, type: "move", x: 12, y: 7 },
  { frame: 1, type: "down" },
  { frame: 2, type: "move", x: 18, y: 7 },
  { frame: 3, type: "up" },
];
const FOCUS = [1, 3, 12, 18, 9] as const;
type Style = (typeof pixelStyles)[number];
type Fault = "lost-up" | "double-scale" | null;

/** Independent pixel membership with checkpoint positions written out by hand. */
export function checkpointOracle(frame: (typeof CHECKPOINTS)[number], dpr: 1 | 2): Raster {
  const width = WIDTH * dpr,
    height = HEIGHT * dpr;
  const rgba = new Uint8Array(width * height * 4);
  const mark = FOCUS[frame];
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      const x = col / dpr,
        y = row / dpr;
      const active = x >= mark && x < mark + 3 && y >= 7 && y < 10;
      const band = x >= 2 && x < 22 && ((y >= 3 && y < 4) || (y >= 12 && y < 13));
      rgba.set(
        active ? [230, 180, 60, 255] : band ? [70, 150, 155, 255] : [18, 32, 49, 255],
        (row * width + col) * 4,
      );
    }
  }
  return { width, height, rgba };
}
const SCRIPT = `
let tick=0, down=false, mark=0, canvas, svg;
const counts=[];
const ns="http://www.w3.org/2000/svg";
function listen(target) {
  target.addEventListener("pointermove", e => {
    mark=Math.min(21,Math.floor(e.clientX));
    counts.push("move");
  });
  target.addEventListener("pointerdown", () => { down=true; counts.push("down"); });
  target.addEventListener("pointerup", () => { down=false; counts.push("up"); });
}
function shapes(paint) {
  paint(0,0,24,16,[18,32,49]);
  paint(2,3,20,1,[70,150,155]);
  paint(2,12,20,1,[70,150,155]);
  const x = down ? mark : 1+tick*2;
  paint(x,7,3,3,[230,180,60]);
}
function animate(paint) {
  shapes(paint);
  requestAnimationFrame(() => { tick++; animate(paint); });
}
const css=([r,g,b])=>"rgb("+r+","+g+","+b+")";
function startFixture() {
  const mode=CONFIG.style;
  if(mode==="p5") {
    new p5(p => {
      p.setup=()=>{
        p.pixelDensity(CONFIG.dpr);
        canvas=p.createCanvas(24,16).elt;
        p.noLoop();
        p.noStroke();
        listen(canvas);
        animate((x,y,w,h,ink) => { p.fill(...ink); p.rect(x,y,w,h); });
      };
    });
  } else if(mode==="canvas") {
    canvas=document.createElement("canvas");
    Object.assign(canvas,{width:24*CONFIG.dpr,height:16*CONFIG.dpr});
    Object.assign(canvas.style,{width:"24px",height:"16px"});
    document.body.append(canvas);
    const ctx=canvas.getContext("2d");
    const scale=CONFIG.dpr * (CONFIG.doubleScale ? CONFIG.dpr : 1);
    ctx.scale(scale,scale);
    listen(canvas);
    animate((x,y,w,h,ink) => { ctx.fillStyle=css(ink); ctx.fillRect(x,y,w,h); });
  } else {
    svg=document.createElementNS(ns,"svg");
    svg.setAttribute("viewBox","0 0 24 16");
    svg.setAttribute("width","24");
    svg.setAttribute("height","16");
    const nodes=Array.from({length:4},()=>svg.appendChild(document.createElementNS(ns,"rect")));
    document.body.append(svg);
    listen(svg);
    let at=0;
    animate((x,y,w,h,ink)=>{
      const rect=nodes[at++%4];
      for(const [key,value] of Object.entries({x,y,width:w,height:h,fill:css(ink)})) rect.setAttribute(key,value);
    });
  }
}
window.captureFixture=async ()=>{
  let geometry=null;
  if(svg) {
    geometry=Array.from(svg.children,(rect)=>{const a=rect.getBBox();return [a.x,a.y,a.width,a.height]});
    canvas=document.createElement("canvas");
    canvas.width=24*CONFIG.dpr;canvas.height=16*CONFIG.dpr;
    const raster = new Image();
    raster.src="data:image/svg+xml;charset=utf-8,"+encodeURIComponent(new XMLSerializer().serializeToString(svg));
    await raster.decode();
    canvas.getContext("2d").drawImage(raster,0,0,canvas.width,canvas.height);
  }
  return {tick, counts:[...counts], width:canvas.width, height:canvas.height,
    logical:[24,16], geometry, rgba:Array.from(canvas.getContext("2d").getImageData(0,0,canvas.width,canvas.height).data)};
};
addEventListener("DOMContentLoaded",startFixture);
`;

export async function inspectCheckpoints(
  lab: BrowserLab,
  style: Style,
  dpr: 1 | 2,
  fault: Fault = null,
) {
  if (
    !pixelStyles.includes(style) ||
    ![1, 2].includes(dpr) ||
    ![null, "lost-up", "double-scale"].includes(fault) ||
    (fault === "double-scale" && (style !== "canvas" || dpr !== 2))
  )
    throw new Error("unknown_checkpoint_fixture");
  const files = new Map<string, Uint8Array>();
  const libraries = style === "p5" ? ["vendor/p5.min.js"] : [];
  if (style === "p5") files.set("vendor/p5.min.js", p5Library("1.11.13"));
  files.set(
    "index.html",
    new TextEncoder().encode(
      `<!doctype html><meta charset="utf-8"><style>body{margin:0}canvas,svg{display:block}</style>` +
        (style === "p5" ? `<script src="vendor/p5.min.js"></script>` : "") +
        `<script>const CONFIG=${JSON.stringify({ style, dpr, doubleScale: fault === "double-scale" })};${SCRIPT}</script>`,
    ),
  );
  const page = await lab.open({
    files,
    width: WIDTH,
    height: HEIGHT,
    devicePixelRatio: dpr,
    libraries,
  });
  try {
    await page.openInput();
    const rows = [];
    const trace = TRACE.filter((event) => fault !== "lost-up" || event.type !== "up");
    for (const frame of CHECKPOINTS) {
      await page.toFrame(frame);
      const seen = await page.page.evaluate<{
        tick: number;
        width: number;
        height: number;
        rgba: number[];
        geometry: number[][] | null;
        logical: number[];
        counts: string[];
      }>("window.captureFixture()");
      const expected = checkpointOracle(frame, dpr);
      const digest = rasterDigest(expected.width, expected.height, expected.rgba);
      const actual =
        seen.width === expected.width &&
        seen.height === expected.height &&
        seen.rgba.length === seen.width * seen.height * 4
          ? rasterDigest(seen.width, seen.height, Uint8Array.from(seen.rgba))
          : null;
      const wantedGeometry = [
        [0, 0, 24, 16],
        [2, 3, 20, 1],
        [2, 12, 20, 1],
        [FOCUS[frame], 7, 3, 3],
      ];
      const geometryMatch =
        style !== "svg" || JSON.stringify(seen.geometry) === JSON.stringify(wantedGeometry);
      rows.push({
        frame,
        expected: digest,
        actual,
        geometry: seen.geometry,
        seen: seen.counts,
        logical: seen.logical,
        backing: [seen.width, seen.height],
        tick: seen.tick,
        match: actual === digest && frame === seen.tick && geometryMatch,
      });
      for (const event of trace.filter((event) => event.frame === frame)) {
        if (event.type === "move") await page.page.mouse.move(event.x, event.y);
        if (event.type === "down") await page.page.mouse.down();
        if (event.type === "up") await page.page.mouse.up();
      }
    }
    const delivered = rows.at(-1)?.seen.join("/") === "move/down/move/up";
    return {
      rows,
      delivered,
      sourceTrace: traceDigest([...TRACE]),
      observedTrace: traceDigest(trace),
      errors: page.errors,
      inputs: await page.externalInputs(),
      browser: lab.version,
      evidenceClass: "synthetic" as const,
    };
  } finally {
    await page.close();
  }
}
