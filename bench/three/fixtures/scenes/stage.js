// What every scene shares: a renderer that fills the page and follows its size.
import * as THREE from "./vendor/three.module.js";

export function stage({ camera, draw }) {
  const renderer = new THREE.WebGLRenderer({ antialias: false, alpha: false });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.NoToneMapping;
  renderer.toneMappingExposure = 1;
  renderer.setPixelRatio(window.devicePixelRatio);
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.setClearColor(0x000000, 1);
  document.body.append(renderer.domElement);
  window.addEventListener("resize", () => {
    if (camera.isPerspectiveCamera) {
      camera.aspect = window.innerWidth / window.innerHeight;
      camera.updateProjectionMatrix();
    }
    renderer.setSize(window.innerWidth, window.innerHeight);
    draw(renderer);
  });
  return renderer;
}
