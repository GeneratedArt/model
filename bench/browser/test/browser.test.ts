import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { createServer } from "node:net";
import { after, before, describe, it } from "node:test";
import { rasterDigest } from "@generatedart/artwork-manifest";
import {
  adapterClass,
  BrowserLab,
  buildBoxFont,
  decodePng,
  encodePng,
  pixelAt,
  sustainedGrowth,
} from "../src/index.ts";
import type { LabPage, OpenOptions } from "../src/index.ts";

const enc = new TextEncoder();
const files = (html: string, more: Record<string, Uint8Array> = {}) =>
  new Map<string, Uint8Array>([["index.html", enc.encode(html)], ...Object.entries(more)]);

describe("png", () => {
  const rgba = Uint8Array.from({ length: 5 * 3 * 4 }, (_, i) => (i * 37) & 255);
  it("re-encoding changes the file and not the raster digest", () => {
    const small = encodePng({ width: 5, height: 3, rgba }, 9);
    const stored = encodePng({ width: 5, height: 3, rgba }, 0);
    assert.notDeepEqual(small, stored);
    for (const file of [small, stored]) {
      const r = decodePng(file);
      assert.equal(rasterDigest(r.width, r.height, r.rgba), rasterDigest(5, 3, rgba));
    }
  });
  it("refuses damaged or unsupported files", () => {
    const good = encodePng({ width: 5, height: 3, rgba });
    assert.throws(() => decodePng(good.slice(1)), /not a PNG/);
    assert.throws(() => decodePng(good.slice(0, 50)), /truncated/);
    const deep = good.slice();
    deep[24] = 16;
    assert.throws(() => decodePng(deep), /unsupported/);
  });
});

describe("adapter names", () => {
  it("never promote an unknown adapter to hardware", () => {
    assert.equal(
      adapterClass("ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device), SwiftShader driver)"),
      "software",
    );
    assert.equal(adapterClass("ANGLE (Apple, Apple M3, OpenGL 4.1)"), "hardware");
    assert.equal(adapterClass("Generic Renderer"), "unknown");
    assert.equal(adapterClass(null), "unknown");
  });
});

describe("browser", async () => {
  const lab = await BrowserLab.launch();
  if (!(lab instanceof BrowserLab)) {
    it("runs in Chromium", (t) => {
      t.skip(`blocked: ${lab.reason}`);
    });
    return;
  }
  const using = async <T>(
    options: Partial<OpenOptions> & Pick<OpenOptions, "files">,
    run: (p: LabPage) => Promise<T>,
  ): Promise<T> => {
    const page = await lab.open({ width: 40, height: 30, ...options });
    try {
      return await run(page);
    } finally {
      await page.close();
    }
  };
  before(() => {
    assert.match(lab.version, /^\d+\./);
  });
  after(() => lab.close());

  it("decodes screenshots to exact colors, sizes and pixel ratios", async () => {
    const html =
      "<style>body{margin:0;background:#102030}div{width:10px;height:10px;background:#ff8000}</style><div></div>";
    for (const devicePixelRatio of [1, 2]) {
      await using({ files: files(html), devicePixelRatio }, async (p) => {
        const shot = await p.capture();
        assert.deepEqual([shot.width, shot.height], [40 * devicePixelRatio, 30 * devicePixelRatio]);
        const edge = 10 * devicePixelRatio;
        assert.deepEqual(pixelAt(shot, edge - 1, edge - 1), [255, 128, 0, 255]);
        assert.deepEqual(pixelAt(shot, edge, edge), [16, 32, 48, 255]);
      });
    }
  });

  it("serves only the bundle and records everything else", async () => {
    const html = `<img src="gone.png"><script src="https://example.com/x.js"></script><script>fetch("https://example.org/a").catch(() => {})</script>`;
    await using({ files: files(html) }, async (p) => {
      assert.deepEqual((await p.externalInputs()).sort(), [
        "network:gone.png",
        "network:https://example.com",
        "network:https://example.org",
      ]);
    });
  });

  it("reports unseeded randomness and the wall clock without replacing randomness", async () => {
    await using(
      {
        files: files(
          "<script>window.r = [Math.random(), Math.random()]; window.d = new Date().toISOString(); window.e = new Date(5).getTime()</script>",
        ),
      },
      async (p) => {
        assert.deepEqual(await p.externalInputs(), ["math.random", "wall-clock"]);
        assert.equal(await p.page.evaluate("d"), "2026-01-01T00:00:00.000Z");
        assert.equal(await p.page.evaluate("e"), 5);
        const first = await p.page.evaluate<number[]>("r");
        await using(
          { files: files("<script>window.r = [Math.random(), Math.random()]</script>") },
          async (q) => {
            assert.notDeepEqual(await q.page.evaluate("r"), first);
          },
        );
      },
    );
    await using({ files: files("<p>quiet</p>") }, async (p) => {
      assert.deepEqual(await p.externalInputs(), []);
    });
  });

  it("sees randomness and clocks that do not go through Math.random and Date", async () => {
    const seen = (script: string) =>
      using({ files: files(`<script>${script}</script>`) }, async (p) => {
        assert.deepEqual(p.errors, []);
        return p.externalInputs();
      });
    for (const script of [
      "window.r = crypto.getRandomValues(new Uint8Array(4))",
      "window.r = self.crypto.getRandomValues.call(crypto, new Uint8Array(4))",
      "if (crypto.randomUUID) crypto.randomUUID(); else crypto.getRandomValues(new Uint8Array(1))",
    ])
      assert.deepEqual(await seen(script), ["math.random"]);
    const frame =
      "const f = document.documentElement.appendChild(document.createElement('iframe'));";
    for (const script of [
      `${frame} f.contentWindow.Math.random()`,
      `${frame} f.contentWindow.Math.random(); f.remove()`,
      "URL.createObjectURL(new Blob(['x']))",
    ])
      assert.deepEqual(await seen(script), ["math.random"], script);
    for (const script of [
      "performance.timeOrigin",
      "performance.timing.navigationStart",
      "performance.toJSON()",
      "performance.mark('a')",
      "performance.getEntriesByType('navigation')",
      "document.timeline.currentTime",
      "new File([], 'a').lastModified",
      "new Intl.DateTimeFormat('en').format()",
      "new Intl.DateTimeFormat('en').formatToParts()",
      `${frame} new f.contentWindow.Date()`,
    ])
      assert.deepEqual(await seen(script), ["wall-clock"], script);
    for (const script of [
      "new File([], 'a', { lastModified: 5 })",
      "[new Date(5)].map(new Intl.DateTimeFormat('en').format)",
    ])
      assert.deepEqual(await seen(script), [], script);
    assert.deepEqual(await seen("new Worker('data:text/javascript,0')"), ["unwatched-worker"]);
    const page = files(
      "<script>addEventListener('ping', (e) => { window.t = e.timeStamp; })</script>",
    );
    await using({ files: page, framesPerSecond: 50 }, async (p) => {
      await p.toFrame(3);
      await p.page.evaluate("dispatchEvent(new Event('ping'))");
      assert.equal(await p.page.evaluate("t"), 60);
      assert.deepEqual(await p.externalInputs(), []);
    });
  });

  it("steps frames and timers in a fixed order", async () => {
    const script = `window.log = [];
      const tick = (t) => { log.push("f" + Math.round(t)); requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
      setInterval(() => log.push("i" + performance.now()), 10);
      setTimeout((x) => log.push(x + performance.now()), 25, "t");
      cancelAnimationFrame(requestAnimationFrame(() => log.push("never")));`;
    await using({ files: files(`<script>${script}</script>`), framesPerSecond: 50 }, async (p) => {
      assert.deepEqual(await p.page.evaluate("log"), []);
      await p.toFrame(2);
      assert.deepEqual(await p.page.evaluate("log"), [
        "i10",
        "i20",
        "f20",
        "t25",
        "i30",
        "i40",
        "f40",
      ]);
      assert.equal(p.frame, 2);
      await assert.rejects(() => p.toFrame(1), RangeError);
    });
  });

  it("leaves time alone when the caller asks for the real clock", async () => {
    await using(
      {
        files: files(
          "<script>window.n = 0; const f = () => { n++; requestAnimationFrame(f); }; f()</script>",
        ),
        clock: "real",
      },
      async (p) => {
        await assert.rejects(() => p.toFrame(1), /controlled clock/);
        assert.ok(
          (await p.page.evaluate<number>(
            "new Promise((r) => { const w = () => (n > 2 ? r(n) : requestAnimationFrame(w)); w(); })",
          )) > 2,
        );
      },
    );
  });

  it("draws the synthetic font with exact edges", async () => {
    const font = buildBoxFont("Synthetic Box", [
      { character: "A", advance: 1000, box: [100, 0, 600, 700] },
    ]);
    const html = `<style>@font-face{font-family:Box;src:url(box.ttf)}body{margin:0;background:#fff;color:#000;font:20px/20px Box}</style>A`;
    await using({ files: files(html, { "box.ttf": font }) }, async (p) => {
      assert.deepEqual(await p.page.evaluate("[...document.fonts].map((f) => f.status)"), [
        "loaded",
      ]);
      const shot = await p.capture();
      // 20 px em: box from x 2 to 12, and from the baseline at y 16 up to y 2.
      const dark = (x: number, y: number) => pixelAt(shot, x, y)[0] < 128;
      assert.deepEqual(
        [dark(1, 8), dark(2, 8), dark(11, 8), dark(12, 8)],
        [false, true, true, false],
      );
      assert.deepEqual(
        [dark(6, 1), dark(6, 2), dark(6, 15), dark(6, 16)],
        [false, true, true, false],
      );
    });
  });

  it("has no way out except the bundle", async () => {
    const datagrams = createSocket("udp4");
    let reached = 0;
    datagrams.on("message", () => reached++);
    const stream = createServer((socket) => {
      reached++;
      socket.destroy();
    });
    await new Promise<void>((done) => datagrams.bind(0, "127.0.0.1", done));
    await new Promise<void>((done) => stream.listen(0, "127.0.0.1", done));
    const { port: tcp } = stream.address() as { port: number };
    const { port: udp } = datagrams.address();
    try {
      const html = `<script>
        const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:${udp}" },
          { urls: "turn:127.0.0.1:${tcp}?transport=tcp", username: "a", credential: "b" }] });
        pc.createDataChannel("x");
        pc.createOffer().then((o) => pc.setLocalDescription(o));
        const socket = new WebSocket("ws://127.0.0.1:${tcp}/");
        window.failed = new Promise((done) => { socket.onerror = () => done(true); });
        if (window.WebTransport) {
          const t = new WebTransport("https://127.0.0.1:${udp}");
          t.ready.catch(() => {}); t.closed.catch(() => {});
        }
      </script>`;
      await using({ files: files(html), clock: "real" }, async (p) => {
        assert.equal(await p.page.evaluate("failed"), true);
        // Without the launch options, both listeners hear from this page well within this time.
        await new Promise((done) => setTimeout(done, 1500));
        const inputs = await p.externalInputs();
        assert.ok(inputs.includes("network:webrtc"));
        assert.ok(inputs.includes(`network:ws://127.0.0.1:${tcp}`));
        assert.ok(inputs.includes(`network:https://127.0.0.1:${udp}`));
      });
      assert.equal(reached, 0);
    } finally {
      datagrams.close();
      stream.close();
    }
  });

  it("survives a malformed address", async () => {
    await using({ files: files('<img src="100%.png">') }, async (p) => {
      assert.deepEqual(await p.externalInputs(), ["network:100%.png"]);
    });
  });

  it("ends page code that never returns, and says so", async () => {
    const html = "<script>requestAnimationFrame(() => { for (;;); })</script>";
    const started = performance.now();
    await using({ files: files(html), deadlineMs: 1000 }, async (p) => {
      await assert.rejects(() => p.toFrame(1), /did not finish in time/);
      const missed = performance.now();
      await assert.rejects(() => p.capture(), /did not finish in time/);
      assert.ok(performance.now() - missed < 500, "later calls fail at once");
    });
    assert.ok(performance.now() - started < 10_000);
  });

  it("does not lose the record when the page goes elsewhere", async () => {
    const random = "location.replace('?seed=' + Math.random())";
    const later = (code: string) => `<script>onload = () => setTimeout(() => { ${code} })</script>`;
    await using({ files: files(later(random)) }, async (p) => {
      await p.toFrame(1);
      assert.deepEqual(await p.externalInputs(), ["math.random", "unwatched-navigation"]);
    });
    const blob = "location = URL.createObjectURL(new Blob(['<p>z'], { type: 'text/html' }))";
    const slow = `<script>setTimeout(() => { ${blob} }, 1000)</script>`;
    await using({ files: files(slow), clock: "real" }, async (p) => {
      await new Promise((done) => setTimeout(done, 1500));
      assert.ok((await p.externalInputs()).includes("unwatched-navigation"));
    });
    await using({ files: files("<script>window.w = open('?window')</script>") }, async (p) => {
      assert.deepEqual(await p.externalInputs(), ["unwatched-window"]);
      await new Promise((done) => setTimeout(done, 300));
      assert.equal(await p.page.evaluate("!w || w.closed"), true);
    });
    const early = `<script>onload = () => { Math.random(); ${blob} }</script>`;
    await assert.rejects(
      () => using({ files: files(early), clock: "real" }, () => Promise.resolve()),
      /went elsewhere/,
    );
    await assert.rejects(
      () => using({ files: files(`<script>${random}</script>`) }, () => Promise.resolve()),
      /went elsewhere/,
    );
  });

  it("runs chained timers and cancelled frames as a browser does", async () => {
    const script = `window.log = []; let n = 0, every = 0;
      setInterval(() => every++, 1);
      const again = () => { n++; setTimeout(again, 0); }; again();
      let second;
      requestAnimationFrame(() => { log.push("first"); cancelAnimationFrame(second); });
      second = requestAnimationFrame(() => log.push("cancelled"));
      class Day extends Date { twice() { return 2 * this.getTime(); } }
      window.sum = [new Day().twice(), new Day(5).twice(), new (new Date().constructor)().getTime()];
      window.t = window.Temporal ? Temporal.Now.instant().epochMilliseconds : sum[2];
      window.day = window.Temporal ? String(Temporal.Now.plainDateISO()) : "2026-01-01";`;
    await using({ files: files(`<script>${script}</script>`), framesPerSecond: 50 }, async (p) => {
      await p.toFrame(3);
      assert.deepEqual(await p.page.evaluate("log"), ["first"]);
      const epoch = Date.UTC(2026, 0, 1);
      assert.deepEqual(await p.page.evaluate("sum"), [2 * epoch, 10, epoch]);
      assert.equal(await p.page.evaluate("t"), epoch);
      assert.equal(await p.page.evaluate("day"), "2026-01-01");
      // Five at once, then one every four milliseconds until 60.
      const n = await p.page.evaluate<number>("n");
      assert.ok(n >= 15 && n <= 25, String(n));
      const every = await p.page.evaluate<number>("every");
      assert.ok(every >= 15 && every <= 25, String(every));
    });
  });

  it("counts a rise that later falls as growth", () => {
    const readings = [0, 0, 1, 5, 1].map((Texture) => ({ Texture }));
    assert.deepEqual(sustainedGrowth(readings), ["Texture"]);
    assert.deepEqual(sustainedGrowth([9, 9, 1, 1].map((Texture) => ({ Texture }))), []);
  });

  it("holds pointer events back until input is opened", async () => {
    const html =
      "<script>seen=0;for(const t of ['mousemove','pointermove'])addEventListener(t,()=>seen++,true)</script>";
    await using({ files: files(html) }, async (p) => {
      await p.page.mouse.move(5, 5);
      assert.equal(await p.page.evaluate("seen"), 0);
      assert.ok((await p.openInput()) > 0);
      await p.page.mouse.move(9, 9);
      assert.equal(await p.page.evaluate("seen"), 2);
    });
  });

  it("reports page errors", async () => {
    await using({ files: files("<script>throw new Error('deliberate')</script>") }, async (p) => {
      assert.deepEqual(p.errors, ["deliberate"]);
    });
    const fail = "throw new Error('hidden')";
    for (const script of [
      `window.onerror = () => true; ${fail}`,
      `addEventListener('error', (e) => e.preventDefault()); ${fail}`,
      `addEventListener('error', (e) => { e.preventDefault(); e.stopImmediatePropagation(); }, true); ${fail}`,
      "addEventListener('unhandledrejection', (e) => e.preventDefault()); Promise.reject(new Error('hidden'))",
      "Promise.reject(new Error('hidden'))",
      `document.open(); document.write('<script>${fail.replaceAll("'", "`")}<\\/script>'); document.close()`,
    ])
      await using({ files: files(`<script>${script}</script>`) }, async (p) => {
        assert.deepEqual(p.errors, ["hidden"], script);
        assert.equal(await p.page.evaluate("typeof __labTell"), "undefined");
      });
    await using({ files: files("<script>throw null</script>") }, async (p) => {
      assert.deepEqual(p.errors, ["null"]);
      await p.page.evaluate("1");
    });
    const resizing = `<div id="d">x</div><script>new ResizeObserver(() => {
      d.style.height = d.offsetHeight + 1 + "px"; }).observe(d)</script>`;
    await using({ files: files(resizing), clock: "real" }, async (p) => {
      await p.page.evaluate(
        "new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))",
      );
      assert.deepEqual(p.errors, []);
    });
    const twice = `<script>${fail}</script>`.repeat(2);
    await using({ files: files(twice) }, async (p) => {
      assert.deepEqual(p.errors, ["hidden", "hidden"]);
      await p.page.evaluate("1");
    });
    await using({ files: files('<img src="gone.png">') }, async (p) => {
      assert.deepEqual(p.errors, []);
      await p.page.evaluate("1");
    });
  });

  it("hears from frames that are closed off", async () => {
    const inside =
      "<script>Math.random(); Date.now(); new Worker('data:text/javascript,0')</script>";
    for (const frame of [
      `<iframe src="data:text/html,${encodeURIComponent(inside)}"></iframe>`,
      `<iframe sandbox="allow-scripts" srcdoc="${inside}"></iframe>`,
    ])
      await using({ files: files(frame) }, async (p) => {
        assert.deepEqual((await p.externalInputs()).sort(), [
          "math.random",
          "unwatched-worker",
          "wall-clock",
        ]);
      });
  });

  it("hears once from a frame inside a closed-off frame, however much it draws", async () => {
    const inside = `<script>const f = document.documentElement.appendChild(document.createElement("iframe"));
      for (let i = 0; i < 1e6; i++) f.contentWindow.Math.random();
      new f.contentWindow.WebSocket("ws://127.0.0.1:1/");</script>`;
    const frame = `<iframe src="data:text/html,${encodeURIComponent(inside)}"></iframe>`;
    const started = performance.now();
    await using({ files: files(frame) }, async (p) => {
      assert.deepEqual((await p.externalInputs()).sort(), [
        "math.random",
        "network:ws://127.0.0.1:1",
      ]);
    });
    assert.ok(performance.now() - started < 15_000);
  });

  it("hears of a lost context in a closed-off frame", async () => {
    const inside =
      "<script>document.createElement('canvas').getContext('webgl2').getExtension('WEBGL_lose_context').loseContext()</script>";
    const frame = `<iframe src="data:text/html,${encodeURIComponent(inside)}"></iframe>`;
    await using({ files: files(frame) }, async (p) => {
      assert.equal(await p.contextLost(), true);
    });
  });

  it("hears of connections tried in frames that are closed off", async () => {
    const inside = "<script>new WebSocket('ws://127.0.0.1:1/'); new RTCPeerConnection()</script>";
    for (const frame of [
      `<iframe src="data:text/html,${encodeURIComponent(inside)}"></iframe>`,
      `<iframe sandbox="allow-scripts" srcdoc="${inside}"></iframe>`,
    ])
      await using({ files: files(frame) }, async (p) => {
        assert.deepEqual((await p.externalInputs()).sort(), [
          "network:webrtc",
          "network:ws://127.0.0.1:1",
        ]);
      });
  });

  it("remembers a lost context after it is restored", async () => {
    const script = `const canvas = document.createElement("canvas");
      canvas.addEventListener("webglcontextlost", (e) => { e.preventDefault(); e.stopImmediatePropagation(); }, true);
      const gl = canvas.getContext("webgl2");
      gl.canvas.addEventListener("webglcontextlost", (e) => e.preventDefault());
      const control = gl.getExtension("WEBGL_lose_context");
      window.back = new Promise((done) => gl.canvas.addEventListener("webglcontextrestored", done));
      window.cycle = async () => { control.loseContext(); await __lab.settle(); await __lab.settle();
        control.restoreContext(); await back; return gl.isContextLost(); };`;
    await using({ files: files(`<script>${script}</script>`) }, async (p) => {
      assert.equal(await p.contextLost(), false);
      assert.equal(await p.page.evaluate("cycle()"), false);
      assert.equal(await p.contextLost(), true);
    });
  });
});
