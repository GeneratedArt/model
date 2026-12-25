// Three nested nodes with rotations in different orders and uneven scales.
// Each node carries four one-color marks: its origin and the ends of its axes.
import * as THREE from "./vendor/three.module.js";
import { stage } from "./stage.js";

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(50, window.innerWidth / window.innerHeight, 0.1, 50);
camera.position.set(2.2, 1.6, 4);
camera.lookAt(0.2, 0.2, -0.5);

const node = (name, parent, colors) => {
  const group = new THREE.Group();
  group.name = name;
  const places = [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1];
  colors.forEach((color, i) => {
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute(
      "position",
      new THREE.Float32BufferAttribute(places.slice(i * 3, i * 3 + 3), 3),
    );
    const size = 5 * window.devicePixelRatio;
    const material = new THREE.PointsMaterial({ color, size, sizeAttenuation: false });
    material.depthTest = false;
    const mark = new THREE.Points(geometry, material);
    mark.name = `${name}-mark-${i}`;
    group.add(mark);
  });
  parent.add(group);
  return group;
};

const arm = node("arm", scene, [0xff0000, 0x00ff00, 0x0000ff, 0xffff00]);
arm.position.set(0.4, -0.2, -1);
arm.rotation.set(0.3, 0.5, -0.2, "XYZ");
arm.scale.set(1.2, 0.8, 1);

const hand = node("hand", arm, [0xff00ff, 0x00ffff, 0xff8000, 0x0080ff]);
hand.position.set(0.9, 1.2, 0.6);
hand.rotation.set(-0.4, 0.2, 0.7, "ZYX");
hand.scale.set(0.5, 0.9, 1.5);

const tip = node("tip", hand, [0x80ff00, 0x8000ff, 0xffffff, 0xff0080]);
tip.position.set(0, 0.8, 0.6);
tip.quaternion.setFromAxisAngle(new THREE.Vector3(1, 1, 0).normalize(), (50 * Math.PI) / 180);

const draw = (renderer) => renderer.render(scene, camera);
const renderer = stage({ camera, draw });
draw(renderer);
window.__three = { THREE, renderer, scene, camera };
