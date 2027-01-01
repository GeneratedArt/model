export interface ApiSourcePin {
  readonly profile: string;
  readonly version: string;
  readonly repository: string;
  readonly revision: string;
  readonly path: string;
  readonly digest: string;
  readonly start: number;
  readonly end: number;
}

const threeWorld = {
  profile: "three",
  version: "0.188.0",
  repository: "mrdoob/three.js",
  revision: "ef8cc6431ec0caea30aa9326dcf5d55d83f77391",
  path: "src/core/Object3D.js",
  digest: "sha256:14475d546f106537a84204e4088f3c9b556742e0831b9142bfe383846ec01af7",
  start: 1014,
  end: 1027,
} as const;
const p5Seed = {
  profile: "p5",
  version: "1.11.13",
  repository: "processing/p5.js",
  revision: "d38a1e3b0f91bae070a0ad26258315198960ca0d",
  path: "src/math/random.js",
  digest: "sha256:7d06f9931ba848067ce6673235b8088f4fe473e51ba8f91cf48a76ad4347d270",
  start: 81,
  end: 84,
} as const;
const openFrameworks = {
  profile: "openframeworks",
  version: "0.12.0",
  repository: "openframeworks/openFrameworks",
  revision: "b818ea0304a0c442239fa3bf0a25e85f608fcc39",
  path: "libs/openFrameworks/app/ofBaseApp.h",
  digest: "sha256:2553dd8db584dad19dee3817b77d324af4a12d96f124fe80f816edeab7e81beb",
} as const;

const processing = {
  profile: "processing",
  version: "4.4.10",
  repository: "processing/processing4",
  revision: "2a5341b52fdc2a41165629bd0afdfda99650bd33",
  path: "core/src/processing/core/PApplet.java",
  digest: "sha256:8d97ae2da68bcacafd65cee4240916e9795f33497375198c2b0051a201076001",
} as const;
const wgsl = {
  profile: "wgsl",
  version: "wgsl-v1",
  repository: "gpuweb/gpuweb",
  revision: "375fd01398683db48c8b2fadab482d0abce0a9d9",
  path: "wgsl/index.bs",
  digest: "sha256:cbe3bf15ba4f7311f9222d8a38a897d28cfb07e4a9108a3cb89910275a5f4e8c",
} as const;

export const API_SOURCE_PINS: Readonly<Partial<Record<string, ApiSourcePin>>> = Object.freeze({
  "three-world": Object.freeze(threeWorld),
  "p5-seed": Object.freeze(p5Seed),
  "cpp-update": Object.freeze({ ...openFrameworks, start: 22, end: 22 }),
  "cpp-shutdown": Object.freeze({ ...openFrameworks, start: 24, end: 24 }),
  "java-clock": Object.freeze({ ...processing, start: 681, end: 693 }),
  "java-settings": Object.freeze({ ...processing, start: 919, end: 936 }),
  "wgsl-binding": Object.freeze({ ...wgsl, start: 9864, end: 9878 }),
  "wgsl-vec3": Object.freeze({ ...wgsl, start: 11840, end: 11842 }),
  "numpy-seed": Object.freeze({
    profile: "numpy",
    version: "2.3.0",
    repository: "numpy/numpy",
    revision: "0532af47d6a815298b7841de00bdbc547104b237",
    path: "numpy/random/_generator.pyx",
    digest: "sha256:90e4583693c3c12969f0913c3583ee1aee82e80f40780426d9c393611fab368c",
    start: 4990,
    end: 5003,
  }),
  "rust-bytes": Object.freeze({
    profile: "wgpu-native",
    version: "27.0.1",
    repository: "gfx-rs/wgpu",
    revision: "c76dea031c688ecef0050dbf60506fff128fb23f",
    path: "wgpu/src/api/queue.rs",
    digest: "sha256:a7f918a08db2b084343a6973eae999e5b92ae862f1d0e4515d16fa78179ed993",
    start: 112,
    end: 149,
  }),
  "blender-mesh": Object.freeze({
    profile: "blender-python",
    version: "4.3",
    repository: "blender/blender",
    revision: "32f5fdce0a0a571a39198edf8d7b5d719bf59f2c",
    path: "scripts/modules/bpy_types.py",
    digest: "sha256:a3bf2ae420b54e50e21c9d7158fa568df1da53145121d739b19c6276ef4be0cd",
    start: 599,
    end: 629,
  }),
});
