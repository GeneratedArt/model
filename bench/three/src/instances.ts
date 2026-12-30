import { sha256 } from "@generatedart/contracts";
import { type BrowserLab, adapterClass, pixelAt } from "@generatedart/bench-browser";
import { sceneFiles } from "./scenes.ts";

const scene = `import * as THREE from "./vendor/three.module.js";
window.observe = () => {
  const renderer = new THREE.WebGLRenderer({antialias:false,preserveDrawingBuffer:true});
  renderer.setSize(96,64);
  renderer.setPixelRatio(1);
  document.body.append(renderer.domElement);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x102234);
  const camera = new THREE.OrthographicCamera(-3,3,2,-2,0.1,10);
  camera.position.z=5;
  const geo=new THREE.PlaneGeometry(0.7,0.7),mat=new THREE.MeshBasicMaterial({color:0xffffff});
  const instances=new THREE.InstancedMesh(geo,mat,3);
  const temp=new THREE.Matrix4();
  [[-1.6,0.65,0,0xc45b24],[0.2,0.1,0,0x24af85],[1.45,-0.75,0,0xefaf50]].forEach(([x,y,z,ink],id)=>{
    instances.setMatrixAt(id,temp.makeTranslation(x,y,z));
    instances.setColorAt(id,new THREE.Color(ink));
  });
  scene.add(instances);
  renderer.render(scene,camera);
  const gl=renderer.getContext();
  const ext=gl.getExtension("WEBGL_debug_renderer_info");
  window.cleanup=()=>{scene.remove(instances);instances.dispose();geo.dispose();mat.dispose();renderer.dispose();};
  return {adapter:ext?gl.getParameter(ext.UNMASKED_RENDERER_WEBGL):null,drawCalls:renderer.info.render.calls,
    triangles:renderer.info.render.triangles,color:renderer.outputColorSpace};
};
`;
export const LANDMARKS = [
  { id: "copper", x: 22, y: 22, rgba: [196, 91, 36, 255] },
  { id: "jade", x: 51, y: 30, rgba: [36, 175, 133, 255] },
  { id: "amber", x: 71, y: 44, rgba: [239, 175, 80, 255] },
] as const;
export async function measureInstances(lab: BrowserLab, wrongOffset = false) {
  const files = sceneFiles("transforms");
  files.set(
    "index.html",
    new TextEncoder().encode(
      '<!doctype html><meta charset=utf-8><style>body{margin:0}</style><script type=module src="scene.js"></script>',
    ),
  );
  files.set(
    "scene.js",
    new TextEncoder().encode(wrongOffset ? scene.replace("1.45,-0.75", "1.45,0.75") : scene),
  );
  const page = await lab.open({
    files,
    width: 96,
    height: 64,
    libraries: ["vendor/three.module.js", "vendor/three.core.js"],
    idFunctions: ["generateUUID"],
  });
  try {
    const telemetry = await page.page.evaluate<{
      adapter: string | null;
      drawCalls: number;
      triangles: number;
      color: string;
    }>("window.observe()");
    const raster = await page.capture();
    const points = LANDMARKS.map((mark) => {
      const actual = pixelAt(raster, mark.x, mark.y);
      return {
        ...mark,
        actual,
        match: actual.every((channel, i) => Math.abs(channel - (mark.rgba[i] ?? 0)) <= 1),
      };
    });
    await page.page.evaluate("window.cleanup()");
    return {
      ...telemetry,
      classification: adapterClass(telemetry.adapter),
      points,
      pixels: raster.digest,
      encoded: sha256(raster.encoded),
      errors: page.errors,
    };
  } finally {
    await page.close();
  }
}
