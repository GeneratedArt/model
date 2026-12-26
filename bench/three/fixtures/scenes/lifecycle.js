// Loads, resizes, renders and disposes a small textured scene once per call to __cycle.
import * as THREE from "./vendor/three.module.js";
import { stage } from "./stage.js";

const camera = new THREE.PerspectiveCamera(50, window.innerWidth / window.innerHeight, 0.1, 50);
camera.position.z = 4;
let scene = new THREE.Scene();
const draw = (renderer) => renderer.render(scene, camera);
const renderer = stage({ camera, draw });

window.__cycle = async (index) => {
  scene = new THREE.Scene();
  const texture = await new THREE.TextureLoader().loadAsync("./textures/painted.png");
  const geometry = new THREE.TorusGeometry(1, 0.3, 8, 16);
  const material = new THREE.MeshLambertMaterial({ map: texture });
  scene.add(new THREE.Mesh(geometry, material), new THREE.AmbientLight(0xffffff, 3));
  const size = index % 2 ? 64 : 96;
  const target = new THREE.WebGLRenderTarget(size, size);
  renderer.setSize(size, size);
  camera.aspect = 1;
  camera.updateProjectionMatrix();
  renderer.setRenderTarget(target);
  draw(renderer);
  renderer.setRenderTarget(null);
  draw(renderer);

  target.dispose();
  texture.dispose();
  geometry.dispose();
  material.dispose();
  scene.clear();
  return { ...renderer.info.memory, programs: renderer.info.programs.length };
};
draw(renderer);
window.__three = { THREE, renderer, scene, camera };
