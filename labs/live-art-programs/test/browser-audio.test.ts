import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { defaultScore, parseScore, type Score } from "../src/score.ts";
import { renderOffline } from "../src/web-audio.ts";
import { Performance } from "../src/performance.ts";

interface OfflineBrowser {
  newPage(options: { serviceWorkers: "block" }): Promise<{
    route(
      pattern: string,
      handler: (route: { abort(): Promise<void> }) => Promise<void>,
    ): Promise<void>;
    evaluate<T>(run: (score: Score) => Promise<T>, score: Score): Promise<T>;
  }>;
  close(): Promise<void>;
}

test(
  "sandboxed Chromium renders the fixed Web Audio lane without devices",
  {
    skip: process.env["GART_RUN_AV_BROWSER"] === "1" ? false : "opt-in sandboxed offline Chromium",
  },
  async (t) => {
    const require = createRequire(import.meta.url);
    const { chromium } = require("playwright") as {
      chromium: {
        launch(options: {
          chromiumSandbox: true;
          headless: true;
          executablePath?: string;
          args: string[];
        }): Promise<OfflineBrowser>;
      };
    };
    const executablePath = process.env["GART_AV_CHROMIUM"];
    const browser = await chromium.launch({
      chromiumSandbox: true,
      headless: true,
      ...(executablePath === undefined ? {} : { executablePath }),
      args: ["--proxy-server=http://127.0.0.1:1", "--proxy-bypass-list=<-loopback>"],
    });
    t.after(() => browser.close());
    const page = await browser.newPage({ serviceWorkers: "block" });
    await page.route("**/*", (route) => route.abort());
    const score = defaultScore();
    const silent = await page.evaluate(renderOffline, parseScore(score).score);
    assert.deepEqual(silent.peak, [0, 0]);
    assert.equal(silent.first, -1);
    const result = await page.evaluate(renderOffline, parseScore({ ...score, mute: false }).score);
    assert.equal(result.frames, 48000);
    assert.equal(result.channels, 2);
    assert.equal(result.sampleRate, 48000);
    assert.ok(result.finite);
    assert.ok(result.first >= 2400 && result.first <= 2415, result.first.toString());
    assert.ok(
      result.peak.every((p) => p > 0.04 && p <= 0.136),
      String(result.peak),
    );
    const [earlyLeft = 0, earlyRight = 0] = result.energy;
    const [lateLeft = 0, lateRight = 0] = result.afterPan;
    assert.ok(earlyLeft > 3 * earlyRight, "initial left pan");
    assert.ok(lateRight > 3 * lateLeft, "later right pan");
    const values = result.windows[0];
    function amplitude(f: number) {
      let a = 0,
        b = 0;
      for (const [i, n] of values.entries()) {
        const phase = (2 * Math.PI * f * i) / 48000;
        a += n * Math.cos(phase);
        b += n * Math.sin(phase);
      }
      return (2 * Math.hypot(a, b)) / values.length;
    }
    assert.ok(amplitude(360) > 0.12);
    assert.ok(amplitude(370) < 0.001);
    const performance = new Performance(score);
    const candidate = { ...score, mute: false };
    assert.equal(
      await performance.stage(candidate, 12000, async (value, digest) => {
        const render = await page.evaluate(renderOffline, value);
        return {
          outcome: "verified",
          digest,
          finite: render.finite,
          peak: Math.max(...render.peak),
        };
      }),
      true,
    );
    performance.advance(4096);
    performance.advance(4096);
    const switched = performance.advance(4096);
    assert.equal(switched[1]?.from, 12000);
    assert.equal(performance.status.current, parseScore(candidate).digest);
    const interrupted = await page.evaluate(
      renderOffline,
      parseScore({
        ...score,
        sampleRate: 44100,
        frames: 44100,
        mute: false,
        cues: [
          { sample: 1000, control: "gain", value: 200, rampSamples: 320 },
          { sample: 1160, control: "gain", value: 0, rampSamples: 160 },
        ],
      }).score,
    );
    assert.equal(interrupted.sampleRate, 44100);
    assert.equal(interrupted.frames, 44100);
    assert.ok(interrupted.first >= 1000 && interrupted.first <= 1015);
    assert.ok((interrupted.peak[0] ?? 0) > 0.075 && (interrupted.peak[0] ?? 0) <= 0.1);
    assert.deepEqual(interrupted.energy, [0, 0]);
    console.log(
      JSON.stringify({
        sampleRate: result.sampleRate,
        frames: result.frames,
        channels: result.channels,
        onsetSample: result.first,
        peak: result.peak,
        spectralPeakHz: 360,
        swapSample: switched[1].from,
        interruptedAt44100: interrupted.first,
      }),
    );
  },
);
