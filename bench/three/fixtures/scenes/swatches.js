// Nine flat squares, 20 pixels each, that take different routes from color to screen.
import * as THREE from "./vendor/three.module.js";
import { stage } from "./stage.js";

const COUNT = 9;
const scene = new THREE.Scene();
const camera = new THREE.OrthographicCamera(0, COUNT, 1, 0, -10, 10);

const load = (file, colorSpace) =>
  new Promise((done) => {
    new THREE.TextureLoader().load(
      file,
      (texture) => {
        texture.name = file;
        texture.colorSpace = colorSpace;
        texture.minFilter = texture.magFilter = THREE.NearestFilter;
        texture.generateMipmaps = false;
        done(texture);
      },
      undefined,
      () => done(null),
    );
  });
const linear = (r, g, b) => new THREE.Color().setRGB(r, g, b, THREE.LinearSRGBColorSpace);

const [painted, measured] = await Promise.all([
  load("./textures/painted.png", THREE.SRGBColorSpace),
  load("./textures/measured.png", THREE.NoColorSpace),
]);

const { MeshBasicMaterial: Basic, MeshLambertMaterial: Lambert } = THREE;
const materials = [
  ["srgb-hex", new Basic({ color: 0x3c8cc8 })],
  ["linear-value", new Basic({ color: linear(0.5, 0.5, 0.5) })],
  ["color-texture", new Basic({ map: painted })],
  ["data-texture", new Basic({ map: measured })],
  ["lit-white", new Lambert({ color: linear(1, 1, 1) })],
  ["lit-color", new Lambert({ color: linear(0.8, 0.4, 0.2) })],
  ["bright", new Basic({ color: linear(2, 1, 0.25) })],
  ["bright-untoned", new Basic({ color: linear(2, 1, 0.25), toneMapped: false })],
  ["half-white", new Basic({ color: 0xffffff, opacity: 0.5, transparent: true })],
];
const square = new THREE.PlaneGeometry(1, 1);
materials.forEach(([name, material], i) => {
  const mesh = new THREE.Mesh(square, material);
  mesh.name = name;
  mesh.position.set(i + 0.5, 0.5, 0);
  scene.add(mesh);
});

// The light arrives 60 degrees from the normal, so half of it counts.
const sun = new THREE.DirectionalLight(0xffffff, Math.PI);
sun.position.set(Math.sqrt(3) / 2, 0, 0.5);
scene.add(sun);
scene.add(new THREE.AmbientLight(0xffffff, 0.1 * Math.PI));

const draw = (renderer) => renderer.render(scene, camera);
const renderer = stage({ camera, draw });
draw(renderer);
window.__three = { THREE, renderer, scene, camera };
