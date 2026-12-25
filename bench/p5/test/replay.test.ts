import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import type { ArtworkManifest } from "@generatedart/artwork-manifest";
import { judgeReplay, recipeDigest, tokenIdentity } from "@generatedart/artwork-manifest";
import type { OpenOptions } from "@generatedart/bench-browser";
import { BrowserLab, pixelAt } from "@generatedart/bench-browser";
import {
  draftManifest,
  HASH,
  p5Library,
  p5Noise,
  p5Random,
  recordedManifest,
  replay,
  requestFor,
  viewBoxTransform,
  workFiles,
  workNamed,
  WORKS,
} from "../src/index.ts";
import type { PreserveAspectRatio, Replay, ReplayRequest } from "../src/index.ts";

const utf8 = new TextEncoder();

describe("replay", { concurrency: 3 }, async () => {
  const lab = await BrowserLab.launch();
  if (!(lab instanceof BrowserLab)) {
    it("replays works in Chromium", (t) => {
      t.skip(`blocked: ${lab.reason}`);
    });
    return;
  }
  after(() => lab.close());

  const run = (name: string, change: (r: ReplayRequest) => void = () => {}) => {
    const work = workNamed(name);
    const request = { ...requestFor(work, recordedManifest(work)), variationSamples: 0 };
    change(request);
    return replay(lab, request);
  };
  const judged = (name: string, seen: Replay) =>
    judgeReplay(recordedManifest(workNamed(name)), seen.observation);
  const pixels = (seen: Replay) => seen.observation.frames.map((f) => f.rgbaDigest);
  const edit = (name: string, code: string) => {
    const files = workFiles(workNamed(name));
    files.set("sketch.js", utf8.encode(code));
    return files;
  };
  const sketch = (name: string) =>
    Buffer.from(workFiles(workNamed(name)).get("sketch.js")!).toString("utf8");
  /** In another Chromium the frozen promise is untested, which must not read as broken. */
  const atPinned = (m: ArtworkManifest) =>
    m.runtime.pinnedEnvironment === null ||
    m.runtime.pinnedEnvironment.engineVersion === lab.version;

  for (const work of WORKS) {
    it(`${work.name}: keeps its recorded promise`, async () => {
      const manifest = recordedManifest(work);
      const seen = await replay(lab, requestFor(work, manifest));
      assert.deepEqual(seen.reasons, []);
      const verdict = judgeReplay(manifest, seen.observation);
      if (atPinned(manifest)) assert.deepEqual(verdict, { outcome: "pass", reasons: [] });
      else assert.notEqual(verdict.outcome, "fail", verdict.reasons.join());
    });
    if (work.promise.class === "variable") continue;
    it(`${work.name}: three fresh repeats agree exactly`, async () => {
      const runs = [await run(work.name), await run(work.name), await run(work.name)];
      for (const again of runs) assert.deepEqual(again.observation, runs[0]!.observation);
      assert.ok(pixels(runs[0]!).length > 0);
    });
  }

  it("hashes that share eight digits draw the same picture and stay different tokens", async () => {
    const twin = `${HASH.slice(0, 10)}${"0".repeat(56)}`;
    const other = `0xdeadbeee${HASH.slice(10)}`;
    const seeded = (hash: string) =>
      run("still", (r) => {
        r.manifest = draftManifest(workNamed("still"), hash);
      });
    const [a, b, c] = await Promise.all([seeded(HASH), seeded(twin), seeded(other)]);
    assert.deepEqual(pixels(a), pixels(b));
    assert.notDeepEqual(pixels(a), pixels(c));
    const minted = (hash: string) => {
      const m = draftManifest(workNamed("still"), hash);
      m.mint = {
        chainId: 84532,
        contract: `0x${"11".repeat(20)}`,
        transaction: `0x${"22".repeat(32)}`,
        blockNumber: 1,
        blockHash: `0x${"33".repeat(32)}`,
      };
      m.token = { tokenId: "1", tokenHash: hash };
      return m;
    };
    assert.notEqual(tokenIdentity(minted(HASH)), tokenIdentity(minted(twin)));
    assert.notEqual(recipeDigest(minted(HASH)), recipeDigest(minted(twin)));
  });

  for (const version of ["1.11.13", "2.4.0"] as const) {
    it(`p5 ${version}: random and noise follow their own seeds and match the formulas`, async () => {
      const files = edit(
        "still",
        `function setup() { createCanvas(8, 8); noLoop();
          const take = (f) => Array.from({ length: 40 }, (_, i) => f(i));
          randomSeed(4000000000); noiseSeed(77);
          const noiseOnly = take((i) => noise(i * 0.37));
          const mixed = take((i) => [random(), noise(i * 0.37)]);
          randomSeed(4000000000);
          window.__out = { noiseOnly, mixed, again: take(() => random()) };
        }`,
      );
      files.set("vendor/p5.min.js", p5Library(version));
      const page = await lab.open({ files, width: 8, height: 8 });
      const out = await page.page.evaluate<{
        noiseOnly: number[];
        mixed: [number, number][];
        again: number[];
      }>("__out");
      await page.close();
      const random = p5Random(4_000_000_000);
      const noise = p5Noise(77);
      out.mixed.forEach(([r, n], i) => {
        const expected = random();
        assert.equal(r, expected);
        assert.equal(out.again[i], expected, "drawing noise must not move the random stream");
        assert.ok(Math.abs(n - noise(i * 0.37)) < 1e-12);
        assert.equal(n, out.noiseOnly[i], "drawing random must not move the noise field");
      });
    });
  }

  it("frame zero, the first drawn frame and an off-by-one capture are told apart", async () => {
    const seen = await run("drift");
    // p5 draws a looping sketch for the first time on the first animation frame.
    assert.deepEqual(seen.uniformFrames, [0]);
    const place = (frame: number) => {
      const raster = seen.rasters.get(frame)!;
      const row = Array.from({ length: 64 }, (_, x) => pixelAt(raster, x, 63)[2] === 250);
      return row.indexOf(true);
    };
    assert.deepEqual([place(1), place(30)], [0, 29]);
    const late = await run("drift", (r) => {
      r.manifest.frame.clock.captureFrames = [0, 1, 31];
    });
    late.observation.frames[2]!.frame = 30; // The mistake: a frame filed under its neighbour.
    late.observation.recipeDigest = seen.observation.recipeDigest;
    const verdict = judged("drift", late);
    if (atPinned(recordedManifest(workNamed("drift"))))
      assert.deepEqual(verdict, { outcome: "fail", reasons: ["pixels_differ"] });
  });

  it("a drifting clock changes a time-based work and its recipe", async () => {
    const [right, slow] = await Promise.all([
      run("drift"),
      run("drift", (r) => {
        r.manifest.frame.clock.framesPerSecond = 50;
      }),
    ]);
    assert.notEqual(pixels(slow)[2], pixels(right)[2]);
    const verdict = judged("drift", slow);
    assert.equal(verdict.outcome, "fail");
    assert.ok(verdict.reasons.includes("recipe_differs"));
  });

  it("size and pixel ratio change the raster, the canvas and the recipe", async () => {
    const dense = await run("still", (r) => {
      r.manifest.frame.devicePixelRatio = 2;
    });
    const wide = await run("still", (r) => {
      r.manifest.frame.width = 96;
    });
    assert.deepEqual(dense.facts.canvas, { width: 128, height: 128, colorSpace: "srgb" });
    assert.equal(dense.facts.pixelDensity, 2);
    assert.equal(dense.rasters.get(0)!.width, 128);
    assert.equal(wide.rasters.get(0)!.width, 96);
    assert.equal(wide.facts.innerWidth, 96);
    for (const seen of [dense, wide])
      assert.ok(judged("still", seen).reasons.includes("recipe_differs"));
  });

  it("a live resize is seen only by a work that handles it", async () => {
    const resized = async (handler: string) => {
      const code = `function setup() { createCanvas(windowWidth, windowHeight); noLoop(); }
        function draw() { background(200, 40, 40); } ${handler}`;
      const page = await lab.open({ files: edit("still", code), width: 40, height: 40 });
      await page.page.setViewportSize({ width: 80, height: 40 });
      await page.toFrame(3);
      const shot = await page.capture();
      await page.close();
      return [shot.width, pixelAt(shot, 79, 20).join()];
    };
    const good = "function windowResized() { resizeCanvas(windowWidth, windowHeight); }";
    assert.deepEqual(await resized(good), [80, "200,40,40,255"]);
    assert.deepEqual(await resized(""), [80, "255,255,255,255"]);
  });

  it("another p5 version is another recipe, even when the pixels agree", async () => {
    const [one, two] = await Promise.all([
      run("still"),
      run("still", (r) => {
        r.files = new Map([...r.files, ["vendor/p5.min.js", p5Library("2.4.0")]]);
      }),
    ]);
    assert.equal(two.facts.p5, "2.4.0");
    assert.deepEqual(pixels(one), pixels(two));
    assert.ok(judged("still", two).reasons.includes("recipe_differs"));
    // Observed: this build of version 2 asks a public CDN for translated messages.
    assert.deepEqual(two.reasons, ["file_missing"]);
    assert.ok(two.logs.missing.some((url) => url.startsWith("https://")));
  });

  it("a missing or undeclared font fails, whatever was drawn", async () => {
    const lost = await run("type", (r) => {
      r.files = new Map([...r.files].filter(([path]) => !path.startsWith("fonts/")));
    });
    assert.equal(lost.outcome, "failed");
    assert.deepEqual(lost.reasons, ["font_missing", "file_missing"]);
    const undeclared = await run("type", (r) => {
      r.fonts = ["Lab Boxes", "Never Declared"];
    });
    assert.deepEqual(undeclared.reasons, ["font_missing"]);
  });

  it("the box font lands on its exact pixels", async () => {
    const raster = (await run("type")).rasters.get(0)!;
    // At 20px, "A" is the box 2..12 by 10..24 from the pen at (4, 24).
    assert.equal(pixelAt(raster, 6, 10).join(), "32,32,32,255");
    assert.equal(pixelAt(raster, 15, 23).join(), "32,32,32,255");
    assert.equal(pixelAt(raster, 5, 15).join(), "255,255,255,255");
    assert.equal(pixelAt(raster, 16, 15).join(), "255,255,255,255");
    assert.equal(pixelAt(raster, 10, 24).join(), "255,255,255,255");
  });

  it("a missing, moved or undelivered event breaks the interactive promise", async () => {
    const trace = workNamed("pointer").trace!;
    const dropped = await run("pointer", (r) => {
      r.trace = trace.filter((_, i) => i !== 3);
    });
    assert.equal(dropped.outcome, "completed");
    assert.deepEqual(judged("pointer", dropped).reasons, [
      "trace_differs",
      "state_differs",
      "state_missing",
    ]);
    const moved = await run("pointer", (r) => {
      r.trace = trace.map((e, i) => (i === 2 ? { frame: 2, type: "move", x: 31, y: 12 } : e));
    });
    assert.ok(judged("pointer", moved).reasons.includes("state_differs"));
    const outside = await run("pointer", (r) => {
      r.trace = [...trace, { frame: 8, type: "move", x: 500, y: 500 }];
    });
    assert.deepEqual(outside.reasons, ["trace_not_delivered"]);
  });

  it("keys reach the work", async () => {
    const seen = await run("pointer", (r) => {
      r.trace = [...workNamed("pointer").trace!, { frame: 7, type: "keydown", key: "c" }];
    });
    assert.deepEqual(seen.reasons, []);
    const blank = await run("pointer", (r) => {
      r.trace = [];
    });
    assert.equal(pixels(seen)[1], pixels(blank)[1]);
  });

  it("the browser's SVG transform equals the computed one", async () => {
    const box = { x: -20, y: 0, width: 120, height: 60 };
    const cases: [number, number, PreserveAspectRatio][] = [
      [120, 120, "xMidYMid meet"],
      [240, 80, "xMinYMax meet"],
      [90, 200, "xMaxYMid slice"],
      [150, 50, "none"],
    ];
    const page = await lab.open({
      files: workFiles(workNamed("rings")),
      width: 120,
      height: 120,
      headScript: "window.$ga={rand:()=>0.5}",
    });
    for (const [width, height, aspect] of cases) {
      await page.page.setViewportSize({ width, height });
      const seen = await page.page.evaluate<number[]>(`(() => {
        const svg = document.querySelector("svg");
        svg.setAttribute("preserveAspectRatio", ${JSON.stringify(aspect)});
        const m = svg.getScreenCTM(), b = document.getElementById("mark").getBBox();
        return [m.a, m.d, m.e, m.f, m.b, m.c, b.x, b.y, b.width, b.height];
      })()`);
      const t = viewBoxTransform(box, { width, height }, aspect);
      const expected = [t.scaleX, t.scaleY, t.translateX, t.translateY, 0, 0, 0, 20, 10, 10];
      seen.forEach((v, i) => {
        assert.ok(Math.abs(v - expected[i]!) < 1e-4, `${aspect} ${i}: ${v} is not ${expected[i]}`);
      });
    }
    await page.close();
  });

  it("SVG units reach the raster at each pixel ratio, and a wrong viewBox does not", async () => {
    const corner = async (ratio: number, box?: string) => {
      const seen = await run("rings", (r) => {
        r.manifest.frame.devicePixelRatio = ratio;
        if (box === undefined) return;
        const html = Buffer.from(r.files.get("index.html")!).toString("utf8");
        r.files = new Map([
          ...r.files,
          ["index.html", utf8.encode(html.replace("-20 0 120 60", box))],
        ]);
      });
      const raster = seen.rasters.get(0)!;
      for (let i = 0; i < raster.width * raster.height; i++) {
        const [x, y] = [i % raster.width, Math.floor(i / raster.width)];
        if (pixelAt(raster, x, y).join() === "176,48,32,255") return [raster.width, x, y];
      }
      return null;
    };
    // The mark is at (0, 20) user units, so (20, 50) CSS pixels.
    assert.deepEqual(await corner(1), [120, 20, 50]);
    assert.deepEqual(await corner(2), [240, 40, 100]);
    assert.deepEqual(await corner(1, "0 0 120 60"), [120, 0, 50]);
  });

  it("a variable work fails for a broken invariant or lost variation, not for varying", async () => {
    const full = (code: string) =>
      run("weather", (r) => {
        r.files = edit("weather", code);
        r.variationSamples = 32;
      });
    const source = sketch("weather");
    const [low, stuck] = await Promise.all([
      full(source.replace("* 0.75", "* 0.8")),
      full(source.replaceAll("Math.random()", "0.5")),
    ]);
    assert.ok(judged("weather", low).reasons.includes("invariant_broken"));
    assert.deepEqual(stuck.observation.variation, { samples: 32, distinct: 1 });
    assert.ok(judged("weather", stuck).reasons.includes("too_little_variation"));
  });

  it("trouble in any of the extra viewings counts", async () => {
    let opened = 0;
    // Only the third viewing gets the bad code, as a rare random branch would.
    const bad = `${sketch("weather")}\nfetch("https://example.com/x").catch(() => {}); throw new Error("rare");`;
    const rare = {
      environment: lab.environment.bind(lab),
      open: (options: OpenOptions) =>
        lab.open(++opened === 3 ? { ...options, files: edit("weather", bad) } : options),
    } as unknown as BrowserLab;
    const work = workNamed("weather");
    const seen = await replay(rare, {
      ...requestFor(work, recordedManifest(work)),
      variationSamples: 4,
    });
    assert.equal(seen.outcome, "failed");
    assert.deepEqual(seen.reasons.sort(), ["file_missing", "page_error"]);
    assert.ok(seen.observation.externalInputs.includes("network:https://example.com"));
    assert.deepEqual(seen.logs.errors, ["rare"]);
  });

  it("a font missing in one extra viewing fails the run", async () => {
    let opened = 0;
    const fontless = workFiles(workNamed("type"));
    fontless.set("sketch.js", utf8.encode(sketch("type").replaceAll("Lab Boxes", "serif")));
    const html = Buffer.from(fontless.get("index.html")!).toString("utf8");
    fontless.set("index.html", utf8.encode(html.replace(/@font-face\s*{[^}]*}/, "")));
    const rare = {
      environment: lab.environment.bind(lab),
      open: (options: OpenOptions) =>
        lab.open(++opened === 2 ? { ...options, files: fontless } : options),
    } as unknown as BrowserLab;
    const work = workNamed("type");
    const seen = await replay(rare, {
      ...requestFor(work, recordedManifest(work)),
      variationSamples: 2,
    });
    assert.deepEqual(seen.reasons, ["font_missing"]);
  });

  it("a lost graphics context fails the run", async () => {
    const seen = await run("still", (r) => {
      const lose = `const gl = document.createElement("canvas").getContext("webgl2");
        gl.getExtension("WEBGL_lose_context").loseContext();`;
      r.files = edit("still", `${sketch("still")}\n${lose}`);
    });
    assert.deepEqual([seen.outcome, seen.reasons], ["failed", ["context_lost"]]);
    let opened = 0;
    const lose = `document.createElement("canvas").getContext("webgl2")
      .getExtension("WEBGL_lose_context").loseContext();`;
    const rare = {
      environment: lab.environment.bind(lab),
      open: (options: OpenOptions) =>
        lab.open(
          ++opened === 3
            ? { ...options, files: edit("weather", `${sketch("weather")}\n${lose}`) }
            : options,
        ),
    } as unknown as BrowserLab;
    const work = workNamed("weather");
    const request = { ...requestFor(work, recordedManifest(work)), variationSamples: 4 };
    assert.deepEqual((await replay(rare, request)).reasons, ["context_lost"]);
  });

  it("a missing letter breaks the promise although most of the page is the same", async () => {
    const seen = await run("type", (r) => {
      const code = sketch("type");
      const fewer = code.replace('fillText("AB"', 'fillText("A"');
      assert.notEqual(fewer, code);
      r.files = edit("type", fewer);
    });
    assert.ok(judged("type", seen).reasons.includes("outside_tolerance"));
  });

  it("a blank page after an error is not evidence, even though repeats agree", async () => {
    // A top-level const with the name of a p5 function hides that function.
    const code = `const stroke = "#4361ee";
      function setup() { createCanvas(64, 64); noLoop(); }
      function draw() { stroke(stroke); ellipse(32, 32, 20, 20); }`;
    const broken = () =>
      run("still", (r) => {
        r.files = edit("still", code);
      });
    const [a, b] = await Promise.all([broken(), broken()]);
    assert.deepEqual(pixels(a), pixels(b));
    assert.deepEqual(a.uniformFrames, [0]);
    assert.equal(a.outcome, "failed");
    assert.deepEqual(a.reasons, ["page_error"]);
  });

  it("an unseeded p5 stream is an undeclared input", async () => {
    const seen = await run("still", (r) => {
      r.files = edit("still", sketch("still").replace(/randomSeed\(.*\);/, ""));
    });
    assert.deepEqual(seen.observation.externalInputs, ["math.random"]);
    assert.ok(judged("still", seen).reasons.includes("undeclared_external_input"));
    // p5's own two start-up calls are listed apart and do not count against a work.
    assert.deepEqual(seen.libraryStartup, { mathRandom: 2, wallClock: 0, ids: 0 });
  });
});
