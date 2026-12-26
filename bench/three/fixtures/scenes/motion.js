// A turning bar on a straight keyframed path. The place comes from elapsed time.
import * as THREE from "./vendor/three.module.js";
import { stage } from "./stage.js";

const scene = new THREE.Scene();
const camera = new THREE.OrthographicCamera(-2, 2, 1.5, -1.5, 0.1, 10);
camera.position.set(0, 0, 5);

const bar = new THREE.Group();
bar.name = "bar";
[0xff0000, 0x00ff00].forEach((color, i) => {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute([i * 0.6, 0, 0], 3));
  const size = 5 * window.devicePixelRatio;
  const mark = new THREE.Points(
    geometry,
    new THREE.PointsMaterial({ color, size, sizeAttenuation: false }),
  );
  mark.name = `bar-mark-${i}`;
  bar.add(mark);
});
scene.add(bar);

const path = new THREE.VectorKeyframeTrack("bar.position", [0, 1], [-1, 0, 0, 1, 0.5, 0]);
const mixer = new THREE.AnimationMixer(scene);
mixer.clipAction(new THREE.AnimationClip("path", 1, [path])).play();

const draw = (renderer) => renderer.render(scene, camera);
const pose = (seconds) => {
  mixer.setTime(seconds);
  bar.rotation.z = (seconds * Math.PI) / 2;
};
const renderer = stage({ camera, draw });
pose(0);
draw(renderer);
renderer.setAnimationLoop((milliseconds) => {
  pose(milliseconds / 1000);
  draw(renderer);
});
window.__three = { THREE, renderer, scene, camera };
