import { accessSync, constants } from "node:fs";
import { probeSandbox } from "../../../packages/artwork-sandbox/src/sandbox.ts";
import { PROFILES, Runner } from "../../../packages/runner/src/runner.ts";
import { inspectProfile, PROFILE_IDS } from "./index.ts";

const locations: Record<string, readonly string[]> = {
  "node-22.24.0-linux-x64": [process.execPath],
  chromium: [process.env["GART_CHROMIUM"] ?? "/opt/pw-browsers/chromium"],
  python3: ["/usr/bin/python3"],
  ffmpeg: ["/usr/bin/ffmpeg"],
  "processing-java": ["/usr/bin/processing-java"],
  // Finding a Python interpreter does not establish that py5 is installed.
  py5: [],
  cargo: ["/usr/bin/cargo"],
  "clang++": ["/usr/bin/clang++"],
  glslangValidator: ["/usr/bin/glslangValidator"],
  rustc: ["/usr/bin/rustc"],
  blender: ["/usr/bin/blender"],
  faust: ["/usr/bin/faust"],
};

const [runner, browser] = await Promise.all([Runner.create(), probeSandbox()]);
const toolchains = new Map(
  Object.entries(locations).map(([tool, paths]) => [
    tool,
    {
      installed: paths.some((path) => {
        try {
          accessSync(path, constants.X_OK);
          return true;
        } catch {
          return false;
        }
      }),
      approvedDigest: PROFILES.toolchains[tool]?.sha256 ?? null,
      observedDigest:
        tool === "chromium"
          ? (browser.browserDigest ?? null)
          : tool === "node-22.24.0-linux-x64" &&
              runner.capability.checks["toolchainPinned"] === true
            ? (PROFILES.toolchains[tool]?.sha256 ?? null)
            : null,
    },
  ]),
);
const inventory = PROFILE_IDS.map((id) =>
  inspectProfile(id, { runner: runner.capability, browser, toolchains }),
);
console.log(JSON.stringify(inventory, null, 2));
