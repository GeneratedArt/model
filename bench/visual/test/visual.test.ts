import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { crc32, deflateSync } from "node:zlib";
import { type RecordOf, sealRecord, sha256 } from "@generatedart/contracts";
import {
  alarms,
  assessHuman,
  assessPerformance,
  baselineDigest,
  buildReport,
  calibrate,
  changeBaseline,
  classifyRenderer,
  compareAnimation,
  compareImages,
  type DecodedPng,
  decodePng,
  DEFECTS,
  deltaE2000,
  type Dimensions,
  encodePng,
  EXACT,
  type HumanReview,
  type Lab,
  measureBrowser,
  PngError,
  rasterNoise,
  type Raster,
  SAME_PLATFORM,
  srgbToLab,
  syntheticImage,
  tolerancesDigest,
} from "../src/index.ts";

const image = syntheticImage(3);
const decode = (raster: Raster, options?: Parameters<typeof encodePng>[1]): DecodedPng =>
  decodePng(encodePng(raster, options));
const reference = decode(image);
const defect = (name: string) => {
  const apply = DEFECTS[name];
  assert.ok(apply);
  return compareImages(reference, decode(apply(image)), SAME_PLATFORM);
};
const isCode = (code: string) => (e: unknown) => e instanceof PngError && e.code === code;

/** Written apart from the encoder under test. Applies one row filter to raw samples. */
function rawPng(
  type: number,
  [width, height]: [number, number],
  bpp: number,
  samples: number[],
  filter: number,
  extra: [string, number[]][] = [],
): Buffer {
  const chunk = (name: string, body: Buffer) => {
    const typed = Buffer.concat([Buffer.from(name), body]);
    const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    size.writeUInt32BE(body.length);
    sum.writeUInt32BE(crc32(typed));
    return Buffer.concat([size, typed, sum]);
  };
  const stride = width * bpp;
  const at = (y: number, x: number) => (y < 0 || x < 0 ? 0 : (samples[y * stride + x] ?? 0));
  const rows: number[] = [];
  for (let y = 0; y < height; y++) {
    rows.push(filter);
    for (let x = 0; x < stride; x++) {
      const [a, b, c] = [at(y, x - bpp), at(y - 1, x), at(y - 1, x - bpp)];
      const nearest = [a, b, c].reduce((best, v) =>
        Math.abs(a + b - c - v) < Math.abs(a + b - c - best) ? v : best,
      );
      const guess = [0, a, b, Math.floor((a + b) / 2), nearest][filter] ?? 0;
      rows.push((at(y, x) - guess + 256) % 256);
    }
  }
  const header = Buffer.from([0, 0, 0, width, 0, 0, 0, height, 8, type, 0, 0, 0]);
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    ...extra.map(([name, body]) => chunk(name, Buffer.from(body))),
    chunk("IDAT", deflateSync(Buffer.from(rows))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

describe("decoding", () => {
  it("undoes every row filter", () => {
    const samples = Array.from({ length: 7 * 5 * 4 }, (_, i) => (i * i * 31 + i * 7) % 256);
    for (const filter of [0, 1, 2, 3, 4]) {
      const { data } = decodePng(rawPng(6, [7, 5], 4, samples, filter));
      assert.deepEqual([...data], samples, `filter ${filter}`);
    }
    assert.throws(() => decodePng(rawPng(6, [7, 5], 4, samples, 5)), isCode("damaged"));
  });

  it("reads grey, colour, palette and their transparency", () => {
    const read = (...args: Parameters<typeof rawPng>) => [...decodePng(rawPng(...args)).data];
    const two: [number, number] = [2, 1];
    assert.deepEqual(read(0, two, 1, [9, 200], 0), [9, 9, 9, 255, 200, 200, 200, 255]);
    assert.deepEqual(read(0, two, 1, [9, 200], 0, [["tRNS", [0, 9]]])[3], 0);
    assert.deepEqual(read(4, two, 2, [9, 50, 200, 60], 0), [9, 9, 9, 50, 200, 200, 200, 60]);
    const rgb = [1, 2, 3, 1, 2, 4];
    assert.deepEqual(read(2, two, 3, rgb, 0, [["tRNS", [0, 1, 0, 2, 0, 3]]]), [
      ...[1, 2, 3, 0],
      ...[1, 2, 4, 255],
    ]);
    const palette: [string, number[]][] = [
      ["PLTE", [10, 20, 30, 40, 50, 60]],
      ["tRNS", [77]],
    ];
    assert.deepEqual(read(3, two, 1, [1, 0], 0, palette), [40, 50, 60, 255, 10, 20, 30, 77]);
    assert.throws(() => read(3, two, 1, [2, 0], 0, palette), isCode("damaged"));
    assert.throws(() => read(3, two, 1, [0, 0], 0), isCode("damaged"));
  });

  it("refuses oversized images and unknown critical chunks before reading pixels", () => {
    const huge = rawPng(6, [1, 1], 4, [0, 0, 0, 0], 0);
    huge.writeUInt32BE(100_000, 16);
    huge.writeUInt32BE(100_000, 20);
    huge.writeUInt32BE(crc32(huge.subarray(12, 29)), 29);
    assert.throws(() => decodePng(huge), isCode("too_large"));
    const chunks: [string, Uint8Array][] = [["ABCD", new Uint8Array()]];
    assert.throws(() => decode(image, { chunks }), isCode("unsupported"));
    assert.doesNotThrow(() => decode(image, { chunks: [["abCd", new Uint8Array()]] }));
  });

  it("round-trips pixels", () => {
    assert.deepEqual(reference.data, image.data);
    assert.equal(reference.profile, "untagged");
  });

  it("treats a re-encoded raster as the same picture and a different file", () => {
    const again = decode(image, { level: 0, filter: 1 });
    const result = compareImages(reference, again, EXACT);
    assert.equal(result.sameBytes, false);
    assert.equal(result.samePixels, true);
    assert.equal(alarms(result), false);
  });

  it("refuses damaged, padded, truncated and unsupported files", () => {
    const bytes = Buffer.from(encodePng(image));
    const flipped = Buffer.from(bytes);
    flipped[60] = (flipped[60] ?? 0) ^ 1;
    assert.throws(() => decodePng(flipped), isCode("damaged"));
    assert.throws(() => decodePng(bytes.subarray(0, 200)), isCode("damaged"));
    assert.throws(() => decodePng(Buffer.concat([bytes, bytes])), isCode("damaged"));
    assert.throws(() => decodePng(Buffer.from("GIF89a")), isCode("not_png"));
    assert.throws(
      () => decode(image, { chunks: [["acTL", new Uint8Array(8)]] }),
      isCode("unsupported"),
    );
  });

  it("refuses more data than the header declares", () => {
    const small: Raster = { width: 1, height: 1, data: new Uint8Array([1, 2, 3, 255]) };
    const bomb = [["IDAT", deflateSync(Buffer.alloc(1 << 20))]] as [string, Uint8Array][];
    assert.throws(() => decode(small, { chunks: bomb }), isCode("damaged"));
  });

  it("refuses unknown methods and bytes after the image data", () => {
    const samples = [1, 2, 3, 255];
    const good = rawPng(6, [1, 1], 4, samples, 0);
    for (const at of [26, 27]) {
      const bad = Buffer.from(good);
      bad[at] = 7;
      bad.writeUInt32BE(crc32(bad.subarray(12, 29)), 29);
      assert.throws(() => decodePng(bad), isCode("damaged"));
    }
    const end = good.length - 12;
    const extra = Buffer.from("00000004494441540102030400000000", "hex");
    extra.writeUInt32BE(crc32(extra.subarray(4, 12)), 12);
    const padded = Buffer.concat([good.subarray(0, end), extra, good.subarray(end)]);
    assert.throws(() => decodePng(padded), isCode("damaged"));
  });

  it("ignores colour hidden under full transparency", () => {
    const clear = (r: number): Raster => ({
      width: 1,
      height: 1,
      data: new Uint8Array([r, 0, 0, 0]),
    });
    const result = compareImages(decode(clear(1)), decode(clear(200)), EXACT);
    assert.equal(result.samePixels, true);
    assert.equal(result.pixels?.changed, 0);
  });
});

describe("colour", () => {
  it("matches the published CIEDE2000 test pairs", () => {
    // Sharma, Wu and Dalal (2005), table 1.
    for (const [a, b, expected] of [
      [[50, 2.6772, -79.7751], [50, 0, -82.7485], 2.0425],
      [[50, 0, 0], [50, -1, 2], 2.3669],
      [[50, 2.49, -0.001], [50, -2.49, 0.0009], 7.1792],
      [[50, 2.5, 0], [73, 25, -18], 27.1492],
      [[60.2574, -34.0099, 36.2677], [60.4626, -34.1751, 39.4387], 1.2644],
      [[22.7233, 20.0904, -46.694], [23.0331, 14.973, -42.5619], 2.0373],
      [[2.0776, 0.0795, -1.135], [0.9033, -0.0636, -0.5514], 0.9082],
    ] as [Lab, Lab, number][]) {
      assert.ok(Math.abs(deltaE2000(a, b) - expected) < 5e-5, `${expected}`);
      assert.ok(Math.abs(deltaE2000(b, a) - expected) < 5e-5, `${expected} reversed`);
    }
  });

  it("converts sRGB primaries to known Lab values", () => {
    const near = (got: Lab, want: Lab) => {
      got.forEach((v, i) => {
        assert.ok(Math.abs(v - (want[i] ?? 0)) < 0.02, `${got.join()} vs ${want.join()}`);
      });
    };
    near(srgbToLab(255, 255, 255), [100, 0, 0]);
    near(srgbToLab(255, 0, 0), [53.24, 80.09, 67.2]);
  });

  it("does not compare colours across profiles", () => {
    const tagged = decode(image, { chunks: [["iCCP", Buffer.from("synthetic profile")]] });
    const result = compareImages(reference, tagged, SAME_PLATFORM);
    assert.equal(result.color.status, "not_valid");
    assert.equal(result.color.reason, "profile_differs");
    assert.equal(result.samePixels, false);
    assert.equal(alarms(result), true);
  });
});

describe("colour tags", () => {
  const u32 = (...values: number[]) => {
    const out = Buffer.alloc(values.length * 4);
    values.forEach((v, i) => out.writeUInt32BE(v, i * 4));
    return out;
  };
  const primaries = [31270, 32900, 64000, 33000, 30000, 60000, 15000, 6000];
  const tag = (...chunks: [string, Uint8Array][]) => decode(image, { chunks });
  it("tells sRGB from every other description", () => {
    assert.equal(tag(["cICP", Buffer.from([1, 13, 0, 1])]).profile, "srgb");
    assert.equal(tag(["cICP", Buffer.from([9, 16, 0, 1])]).profile, "cicp 09100001");
    assert.equal(tag(["gAMA", u32(45455)], ["cHRM", u32(...primaries)]).profile, "untagged");
    const wide = [31270, 32900, 68000, 32000, 26500, 69000, 15000, 6000];
    assert.match(tag(["cHRM", u32(...wide)]).profile, /^custom /);
    // cICP outranks a profile, a profile outranks sRGB, and sRGB outranks gamma.
    const icc: [string, Uint8Array] = ["iCCP", Buffer.from("p")];
    const srgb: [string, Uint8Array] = ["sRGB", Buffer.from([0])];
    assert.match(tag(icc, ["cICP", Buffer.from([9, 16, 0, 1])]).profile, /^cicp /);
    assert.match(tag(srgb, icc).profile, /^icc /);
    assert.equal(tag(["gAMA", u32(100_000)], srgb).profile, "srgb");
  });
  it("does not call two gammas the same picture", () => {
    const [a, b] = [tag(["gAMA", u32(100_000)]), tag(["gAMA", u32(50_000)])];
    const result = compareImages(a, b, EXACT);
    assert.equal(result.samePixels, false);
    assert.equal(result.color.reason, "profile_differs");
  });
  it("refuses chunks that are out of place, so that no viewer reads the file another way", () => {
    type Part = [string, Uint8Array];
    const none = new Uint8Array();
    const build = (parts: Part[]) => {
      const out = [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])];
      for (const [name, body] of parts) {
        const typed = Buffer.concat([Buffer.from(name), body]);
        const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
        size.writeUInt32BE(body.length);
        sum.writeUInt32BE(crc32(typed));
        out.push(size, typed, sum);
      }
      return Buffer.concat(out);
    };
    const header = (type: number): Part => [
      "IHDR",
      Buffer.from([0, 0, 0, 1, 0, 0, 0, 1, 8, type, 0, 0, 0]),
    ];
    const packed = (samples: number) => deflateSync(Buffer.alloc(samples + 1));
    const data = (samples: number): Part => ["IDAT", packed(samples)];
    const split = (samples: number): [Part, Part] => [
      ["IDAT", packed(samples).subarray(0, 4)],
      ["IDAT", packed(samples).subarray(4)],
    ];
    const srgb: Part = ["cICP", Buffer.from([1, 13, 0, 1])];
    const icc: Part = ["iCCP", Buffer.from("synthetic profile")];
    const palette: Part = ["PLTE", new Uint8Array(6)];
    const clear: Part = ["tRNS", new Uint8Array(1)];
    const end: Part = ["IEND", none];
    const [first, second] = split(1);

    for (const good of [
      [header(3), srgb, palette, clear, data(1), end],
      [header(3), palette, first, second, end],
      [header(2), palette, ["tRNS", new Uint8Array(6)], data(3), end],
      [header(0), ["tRNS", new Uint8Array(2)], data(1), end],
    ] as Part[][]) {
      assert.doesNotThrow(() => decodePng(build(good)), good.map(([name]) => name).join(" "));
    }
    for (const bad of [
      [header(3), icc, palette, data(1), srgb, end],
      [header(3), icc, palette, srgb, data(1), end],
      [header(0), icc, data(1), srgb, end],
      [header(3), palette, palette, data(1), end],
      [header(2), data(3), palette, end],
      [header(3), clear, palette, data(1), end],
      [header(2), ["tRNS", new Uint8Array(6)], palette, data(3), end],
      [header(3), palette, clear, clear, data(1), end],
      [header(3), palette, data(1), clear, end],
      [header(3), palette, ["tRNS", new Uint8Array(3)], data(1), end],
      [header(3), palette, ["tRNS", none], data(1), end],
      [header(0), ["tRNS", new Uint8Array(6)], data(1), end],
      [header(6), ["tRNS", new Uint8Array(2)], data(4), end],
      [header(0), palette, data(1), end],
      [header(4), palette, data(2), end],
      [header(3), ["PLTE", new Uint8Array(4)], data(1), end],
      [header(3), ["PLTE", none], data(1), end],
      [header(3), ["PLTE", new Uint8Array(771)], data(1), end],
      [header(3), palette, first, ["tEXt", none], second, end],
      [header(0), data(1), ["IEND", new Uint8Array(1)]],
    ] as Part[][]) {
      const order = bad.map(([name, body]) => `${name}(${body.length})`).join(" ");
      assert.throws(() => decodePng(build(bad)), isCode("damaged"), order);
    }
  });

  it("refuses short, long and repeated colour chunks", () => {
    for (const chunks of [
      [["gAMA", new Uint8Array(2)]],
      [["cHRM", new Uint8Array(33)]],
      [
        ["sRGB", new Uint8Array(1)],
        ["sRGB", new Uint8Array(1)],
      ],
    ] as [string, Uint8Array][][]) {
      assert.throws(() => decode(image, { chunks }), isCode("damaged"));
    }
  });
  it("measures the colour of translucent pixels", () => {
    const fill = (r: number, b: number) =>
      decode({
        width: 16,
        height: 16,
        data: new Uint8Array(16 * 16 * 4).map((_, i) => [r, 0, b, 254][i % 4] ?? 0),
      });
    const { color } = compareImages(fill(255, 0), fill(0, 255), SAME_PLATFORM);
    assert.equal(color.status, "fail");
    assert.ok(color.max !== null && color.max > 50);
  });
});

describe("defects", () => {
  it("locates a 5 by 5 hole that the changed ratio alone would miss", () => {
    const { pixels, perceptual } = defect("small-hole");
    assert.deepEqual(pixels?.regions[0], { x: 61, y: 40, width: 5, height: 5, pixels: 25 });
    assert.equal(pixels.status, "fail");
    assert.equal(perceptual?.status, "fail");
    const large = syntheticImage(3, 512, 512);
    const apply = DEFECTS["small-hole"];
    assert.ok(apply);
    const inLarge = compareImages(decode(large), decode(apply(large)), SAME_PLATFORM);
    assert.ok(inLarge.pixels && inLarge.pixels.ratio < SAME_PLATFORM.maxChangedRatio);
    assert.equal(inLarge.pixels.status, "fail");
  });

  it("names a one-pixel shift and a colour error for what they are", () => {
    assert.deepEqual(defect("one-pixel-shift").geometry.shift, { dx: 1, dy: 0 });
    const cast = defect("color-cast");
    assert.equal(cast.geometry.status, "pass");
    assert.equal(cast.color.status, "fail");
    // Structure is intact, which is why similarity alone is not enough.
    assert.equal(cast.perceptual?.status, "pass");
  });

  it("sees lost opacity", () => {
    assert.equal(defect("lost-alpha").pixels?.status, "fail");
  });

  it("measures the worst colour as well as the 95th percentile", () => {
    const paint = (n: number, by: number) => {
      const data = Uint8Array.from(image.data);
      for (let i = 0; i < n; i++) data[i * 4] = (data[i * 4] ?? 0) + by;
      return compareImages(reference, decode({ ...image, data }), SAME_PLATFORM);
    };
    const few = paint(4, 60);
    assert.equal(few.pixels?.status, "pass");
    assert.equal(few.color.p95, 0);
    assert.equal(few.color.status, "fail");
    const tenth = paint(1639, 2);
    assert.ok(tenth.color.p95 !== null && tenth.color.p95 > 0);
    assert.ok(tenth.color.max !== null && tenth.color.p95 <= tenth.color.max);
  });

  it("compares transparent images on black as well as on white", () => {
    // White at half opacity cannot be told from solid white on a white page.
    const solid = new Uint8Array(32 * 32 * 4).fill(255);
    const half = Uint8Array.from(solid, (v, i) => (i % 4 === 3 && i > 2048 ? 128 : v));
    const both = [solid, half].map((data) => decode({ width: 32, height: 32, data }));
    const [a, b] = both;
    assert.ok(a && b);
    assert.equal(compareImages(a, b, SAME_PLATFORM).perceptual?.status, "fail");
  });

  it("does not resize to compare", () => {
    const result = compareImages(reference, decode(syntheticImage(3, 64, 64)), SAME_PLATFORM);
    assert.equal(result.geometry.status, "fail");
    assert.equal(result.pixels, null);
    assert.equal(result.color.status, "not_valid");
  });

  it("catches every seeded defect without alarming on rounding noise", () => {
    const result = calibrate(SAME_PLATFORM, [1, 2, 3, 4, 5, 6]);
    assert.equal(result.falseAlarms, 0);
    for (const [name, { trials, detected }] of Object.entries(result.defects)) {
      assert.equal(detected, trials, name);
    }
    // Zero tolerance is not a safe default across machines.
    assert.equal(alarms(compareImages(reference, decode(rasterNoise(image, 9)), EXACT)), true);
  });

  it("pins its limits by digest", () => {
    assert.notEqual(tolerancesDigest(EXACT), tolerancesDigest(SAME_PLATFORM));
    assert.throws(() => compareImages(reference, reference, { ...EXACT, channel: 0.5 }));
  });
});

describe("animation", () => {
  const frames = (seeds: number[]) =>
    seeds.map((seed, i) => ({ atMs: i * 100, image: decode(syntheticImage(seed, 48, 48)) }));
  const expected = frames([1, 2, 3, 4]);
  it("separates a match, drift, a freeze and a missing checkpoint", () => {
    assert.equal(compareAnimation(expected, frames([1, 2, 3, 4]), EXACT).status, "pass");
    const late = compareAnimation(expected, frames([1, 1, 2, 3]), EXACT);
    assert.deepEqual(late.drift[0], { atMs: 100, matchesMs: 0 });
    assert.ok(late.reasons.includes("timing_drift"));
    const frozen = compareAnimation(expected, frames([1, 1, 1, 1]), EXACT);
    assert.ok(frozen.reasons.includes("animation_frozen"));
    const short = compareAnimation(expected, frames([1, 2, 3]), EXACT);
    assert.deepEqual(short.reasons, ["checkpoint_missing"]);
    assert.equal(compareAnimation(frames([1]), frames([1]), EXACT).status, "not_measured");
  });
  it("does not pass frames whose colour changed or cannot be measured", () => {
    const tagged = (profile: string) =>
      [1, 2].map((seed, i) => ({
        atMs: i * 100,
        image: decode(syntheticImage(seed, 48, 48), { chunks: [["iCCP", Buffer.from(profile)]] }),
      }));
    const changed = compareAnimation(frames([1, 2]), tagged("a"), EXACT);
    assert.deepEqual([changed.status, changed.reasons], ["fail", ["checkpoint_differs"]]);
    const same = compareAnimation(tagged("a"), tagged("a"), EXACT);
    assert.deepEqual([same.status, same.reasons], ["not_measured", ["color_not_measured"]]);
    const cast = DEFECTS["color-cast"];
    assert.ok(cast);
    const warm = expected.map(({ atMs }, i) => ({
      atMs,
      image: decode(cast(syntheticImage(i + 1, 48, 48))),
    }));
    const loose = { ...SAME_PLATFORM, channel: 255, minMeanSsim: -1, minWindowSsim: -1 };
    assert.equal(compareAnimation(expected, warm, loose).status, "fail");
  });
});

describe("performance", () => {
  const sample = {
    startupMs: 80,
    frameMs: new Array<number>(60).fill(16),
    cpuMs: null,
    gpuMemoryBytes: null,
    graphics: "software" as const,
  };
  const budget = { graphics: "software" as const, maxStartupMs: 100, maxP95FrameMs: 20 };
  it("keeps unmeasured values null and never compares software with hardware", () => {
    const ok = assessPerformance(sample, budget);
    assert.equal(ok.status, "pass");
    assert.equal(ok.gpuMemoryBytes, null);
    assert.equal(ok.framesPerSecond, 62.5);
    assert.equal(
      assessPerformance(sample, { ...budget, graphics: "hardware" }).status,
      "not_comparable",
    );
    assert.equal(assessPerformance(sample, null).status, "not_measured");
    assert.equal(assessPerformance(null, budget).startupMs, null);
    assert.equal(assessPerformance({ ...sample, frameMs: [16] }, budget).status, "not_measured");
  });
  it("does not pass a sample or budget that is not a measurement", () => {
    for (const bad of [
      { frameMs: new Array<number>(60).fill(NaN) },
      { frameMs: new Array<number>(60).fill(0) },
      { startupMs: NaN },
      { startupMs: -1 },
    ]) {
      const result = assessPerformance({ ...sample, ...bad }, budget);
      assert.deepEqual([result.status, result.reasons], ["not_measured", ["sample_not_valid"]]);
      assert.equal(result.framesPerSecond, null);
    }
    assert.throws(() => assessPerformance(sample, { ...budget, maxStartupMs: NaN }), RangeError);
  });
  it("uses the slow frames and not the average", () => {
    const frameMs = [...new Array<number>(54).fill(10), ...new Array<number>(6).fill(90)];
    assert.deepEqual(assessPerformance({ ...sample, frameMs }, budget).reasons, [
      "frames_over_budget",
    ]);
  });
  it("classifies only renderers it recognises", () => {
    assert.equal(classifyRenderer("ANGLE (Google, Vulkan (SwiftShader Device))"), "software");
    assert.equal(classifyRenderer("ANGLE (NVIDIA GeForce RTX 4090)"), "hardware");
    assert.equal(classifyRenderer(""), "unknown");
  });
});

const review = (reviewer: string, change: Partial<HumanReview> = {}): HumanReview => ({
  itemId: "work-1",
  reviewer,
  capacity: "reviewer",
  blinded: true,
  intentPreserved: "yes",
  preference: "none",
  veto: false,
  minutes: 4,
  ...change,
});

describe("human judgement", () => {
  const assess = (...reviews: HumanReview[]) => assessHuman("work-1", reviews, ["maker"]);
  it("stays pending without two blinded, independent people", () => {
    assert.equal(assess().status, "pending");
    assert.equal(assess(review("a")).status, "pending");
    assert.equal(assess(review("a"), review("b", { blinded: false })).status, "pending");
    assert.equal(assess(review("a"), review("maker")).status, "pending");
    assert.equal(assess(review("a"), review("b")).status, "agreed");
  });
  it("keeps disagreement and lets the artist's veto stand", () => {
    assert.equal(assess(review("a"), review("b", { intentPreserved: "no" })).status, "disagreed");
    const veto = assess(review("a"), review("b"), review("c", { capacity: "artist", veto: true }));
    assert.equal(veto.status, "vetoed");
    assert.equal(veto.reviews.length, 3);
    assert.equal(assess(review("a"), review("b", { veto: true })).status, "disagreed");
    assert.equal(assess(review("a", { minutes: null }), review("b")).minutes, null);
    assert.throws(() => assess(review("a"), review("a")));
  });
});

describe("report", () => {
  const dimensions: Dimensions = {
    technical: { status: "pass", failures: [] },
    integrity: { status: "pass", reason: null },
    image: compareImages(reference, reference, EXACT),
    animation: null,
    performance: assessPerformance(null, null),
    human: assessHuman("work-1", [], []),
  };
  it("lists what failed and what is unresolved, and has no overall score", () => {
    const report = buildReport("work-1", "synthetic", "chromium", dimensions);
    assert.deepEqual(report.failed, []);
    assert.deepEqual(report.unresolved, ["performance", "human"]);
    assert.deepEqual(
      Object.keys(report).filter((k) => /score|overall|rank|grade|verdict/i.test(k)),
      [],
    );
    const broken = buildReport("work-1", "synthetic", "chromium", {
      ...dimensions,
      integrity: { status: "fail", reason: "damaged" },
      image: null,
    });
    assert.deepEqual(broken.failed, ["integrity"]);
    assert.ok(broken.unresolved.includes("pixels"));
  });

  it("does not let agreement that intent was lost read as a pass", () => {
    const human = assessHuman(
      "work-1",
      [review("a", { intentPreserved: "no" }), review("b", { intentPreserved: "no" })],
      [],
    );
    assert.deepEqual(buildReport("work-1", "synthetic", "x", { ...dimensions, human }).failed, [
      "human",
    ]);
  });
});

describe("baselines", () => {
  const next = {
    itemId: "work-1",
    platform: "chromium",
    pixelDigest: reference.pixelDigest,
    profile: reference.profile,
    tolerancesDigest: tolerancesDigest(EXACT),
    proposedBy: "writer-1",
  };
  type Decision = RecordOf<"Decision">;
  const decide = (change: Partial<Omit<Decision, "digest">> = {}) =>
    sealRecord<"Decision">({
      schema: "Decision",
      schemaVersion: 1,
      id: "dec_baseline",
      project: "synthetic",
      classification: "public",
      policyVersion: "visual-1",
      createdAt: "2026-01-01T00:00:00.000Z",
      provenance: {
        producer: "person-1",
        method: "human",
        evidenceClass: "synthetic",
        derivedFrom: [],
      },
      subject: null,
      kind: "review",
      verdict: "approve",
      target: { digest: baselineDigest(next), authoredBy: "writer-1" },
      decidedBy: { id: "person-1", role: "verifier" },
      reasons: ["intent_confirmed"],
      evidence: [{ id: "rcp_capture", digest: sha256("capture") }],
      expiresAt: null,
      ...change,
    });
  const now = new Date("2026-02-01T00:00:00.000Z");
  it("changes only on a person's independent approval of that exact image", () => {
    assert.equal(changeBaseline(next, decide(), now).changed, true);
    const provenance = { ...decide().provenance, method: "model" as const };
    for (const [decision, reason] of [
      [null, "approval_missing"],
      [decide({ provenance }), "a_model_cannot_approve_a_reference"],
      [decide({ verdict: "reject" }), "not_an_approval"],
      [
        decide({ target: { digest: sha256("other"), authoredBy: "writer-1" } }),
        "approval_for_another_baseline",
      ],
      [
        decide({ target: { digest: baselineDigest(next), authoredBy: "writer-2" } }),
        "approval_names_another_author",
      ],
      [decide({ expiresAt: "2026-01-02T00:00:00.000Z" }), "approval_expired"],
      [decide({ createdAt: "2026-03-01T00:00:00.000Z" }), "approval_from_the_future"],
    ] as [Decision | null, string][]) {
      assert.deepEqual(changeBaseline(next, decision, now), { changed: false, reason });
    }
    for (const other of [
      { itemId: "work-2" },
      { platform: "firefox" },
      { tolerancesDigest: tolerancesDigest(SAME_PLATFORM) },
      { pixelDigest: sha256("another image") },
      // The same pixels, shown through another profile.
      { profile: decode(image, { chunks: [["iCCP", Buffer.from("profile")]] }).profile },
    ]) {
      assert.deepEqual(changeBaseline({ ...next, ...other }, decide(), now), {
        changed: false,
        reason: "approval_for_another_baseline",
      });
    }
  });
});

describe("browser cells", () => {
  it("reports each cell as measured or unsupported, and never leaves one out", async (t) => {
    const cells = await Promise.all(
      (["chromium", "firefox"] as const).map((b) => measureBrowser(b, 2)),
    );
    for (const cell of cells) {
      if (cell.status === "unsupported") {
        assert.match(cell.reason, /_not_installed$/);
        t.diagnostic(`${cell.browser}: ${cell.reason}`);
        continue;
      }
      for (const [name, shots] of Object.entries(cell.captures)) {
        assert.equal(shots.length, 2);
        assert.equal(new Set(shots.map((s) => s.pixelDigest)).size, 1, name);
      }
      // Canvas transparency survives capture.
      assert.equal(cell.captures["alpha-overlap"]?.[0]?.hasTransparency, true);
      assert.equal(cell.performance.gpuMemoryBytes, null);
    }
  });
});
