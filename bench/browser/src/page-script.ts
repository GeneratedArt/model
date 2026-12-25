/**
 * Runs in the page before any of the artwork's code. It is passed to the browser as text,
 * so it must not refer to anything outside itself.
 *
 * It always counts uses of unseeded randomness, `crypto` included, and the wall clock. It replaces time only
 * in the "controlled" mode, which the caller chooses and the report states. It never
 * replaces Math.random: hiding unseeded randomness would change the work.
 */
export function installLab(options: {
  clock: "controlled" | "real";
  framesPerSecond: number;
  libraries: string[];
  idFunctions: string[];
}): void {
  const page = globalThis as unknown as Record<string, unknown> & {
    setTimeout: (run: () => void, ms: number) => number;
    performance: { now: () => number };
  };
  /**
   * A line to the lab. Its name is gone before the page's code runs, which keeps it out of
   * the way and does not stop a page that looks for the browser driver's own names. It must
   * come first, or the work's own handler could stop an error before it is seen.
   */
  const tell = page["__labTell"] as
    ((kind: "error" | "input" | "lost", what: string) => void) | undefined;
  delete page["__labTell"];
  const target = globalThis as unknown as EventTarget;
  if (tell) {
    const words = (thrown: unknown) =>
      thrown instanceof Object && "message" in thrown ? String(thrown.message) : String(thrown);
    target.addEventListener(
      "error",
      (event) => {
        const { error, message } = event as Event & { error?: unknown; message?: string };
        // A file that did not load is an event too, but it has no message.
        if (!event.isTrusted || message === undefined) return;
        // Only says that a size settles one frame later. Browsers do not count it either.
        if (error == null && message.startsWith("ResizeObserver loop")) return;
        tell("error", error == null ? message.replace(/^Uncaught /, "") : words(error));
      },
      true,
    );
    target.addEventListener(
      "unhandledrejection",
      (event) => {
        if (event.isTrusted) tell("error", words((event as Event & { reason: unknown }).reason));
      },
      true,
    );
  }
  interface Shared {
    used: typeof own;
    graphics: typeof ownGraphics;
    alone: boolean;
  }
  /** A frame inside the page reports to the page, because the frame may be gone by the end. */
  const shared = (() => {
    try {
      const above = (globalThis as unknown as { parent: { __lab?: Shared } }).parent;
      return above.__lab;
    } catch {
      return undefined; // A data or sandboxed frame.
    }
  })();
  const own = { mathRandom: 0, wallClock: 0, workers: 0, network: [] as string[] };
  const ownGraphics = { losses: 0, contexts: new Set<{ isContextLost(): boolean }>() };
  const used = shared?.used ?? own;
  const graphics = shared?.graphics ?? ownGraphics;
  // Nobody can read the counts of a frame that is closed off, so it tells the lab itself.
  const alone = shared?.alone ?? page["top"] !== globalThis;
  /** Once each, or a frame that draws random numbers all day would stall the browser. */
  const told = new Set<string>();
  const report = (kind: "input" | "lost", what: string) => {
    if (!alone || told.has(kind + what)) return;
    told.add(kind + what);
    tell?.(kind, what);
  };
  const note = (input: "mathRandom" | "wallClock" | "workers") => {
    used[input]++;
    report(
      "input",
      { mathRandom: "math.random", wallClock: "wall-clock", workers: "unwatched-worker" }[input],
    );
  };
  const noteNetwork = (to: string) => {
    used.network.push(to);
    report("input", `network:${to}`);
  };
  // A lost context accepts every call and draws nothing. The lab listens before the work can,
  // on the window and on each canvas, so that the work cannot stop the news.
  const lossEvents = ["webglcontextlost", "contextlost"];
  const lose = () => {
    graphics.losses++;
    report("lost", "");
  };
  for (const type of lossEvents) target.addEventListener(type, lose, true);
  const listened = new WeakSet<EventTarget>();
  const realListen = Reflect.get(EventTarget.prototype, "addEventListener") as (
    ...args: unknown[]
  ) => void;
  const listen = (canvas: EventTarget) => {
    if (listened.has(canvas)) return;
    listened.add(canvas);
    for (const type of lossEvents) Reflect.apply(realListen, canvas, [type, lose, true]);
  };
  for (const name of ["HTMLCanvasElement", "OffscreenCanvas"]) {
    const canvas = (page[name] as { prototype: object } | undefined)?.prototype;
    const real = canvas && (Reflect.get(canvas, "getContext") as unknown);
    if (!canvas || typeof real !== "function") continue;
    Reflect.set(canvas, "getContext", function (this: EventTarget, ...args: unknown[]) {
      listen(this);
      const context: unknown = Reflect.apply(real, this, args);
      const known = context as { isContextLost(): boolean } | null;
      if (known && "isContextLost" in known) graphics.contexts.add(known);
      return context;
    });
    Reflect.set(canvas, "addEventListener", function (this: EventTarget, ...args: unknown[]) {
      listen(this);
      Reflect.apply(realListen, this, args);
    });
  }
  const contextLost = () =>
    graphics.losses > 0 || [...graphics.contexts].some((c) => c.isContextLost());
  const libraryStartup = { mathRandom: 0, wallClock: 0, ids: 0 };
  /** True only when a library file's named id function called Math.random directly. */
  const callerMakesIds = () => {
    if (options.idFunctions.length === 0) return false;
    // Frames: this function, count, Math.random, then the caller.
    const caller = new Error().stack?.split("\n")[4] ?? "";
    const [, name, path] = /at (\S+) \(https?:\/\/[^/]+\/(.+?):\d+:\d+\)/.exec(caller) ?? [];
    return options.idFunctions.includes(name ?? "") && options.libraries.includes(path ?? "");
  };
  /**
   * `currentScript` is set only while a classic script file is first being run. A library
   * calling Math.random then is making its own ids. Later calls are made for the work.
   */
  const count = (input: "mathRandom" | "wallClock") => {
    const { document } = globalThis as unknown as {
      document: { currentScript: { src?: string } | null };
    };
    const source = document.currentScript?.src;
    const starting =
      source !== undefined &&
      source !== "" &&
      options.libraries.some((path) => new URL(path, new URL("/", source)).href === source);
    if (!starting && input === "mathRandom" && callerMakesIds()) {
      libraryStartup.ids++;
      return;
    }
    if (starting) libraryStartup[input]++;
    else note(input);
  };
  const realTimeout = page.setTimeout.bind(globalThis);
  const settle = () => new Promise<void>((done) => realTimeout(done, 0));

  let inputOpen = false;
  let heldBack = 0;
  const hover = ["over", "enter", "move"].flatMap((kind) => [`pointer${kind}`, `mouse${kind}`]);
  for (const type of hover) {
    (globalThis as unknown as EventTarget).addEventListener(
      type,
      (event) => {
        if (inputOpen) return;
        heldBack++;
        event.stopImmediatePropagation();
      },
      true,
    );
  }
  const openInput = () => {
    inputOpen = true;
    return heldBack;
  };

  const realRandom = Math.random.bind(Math);
  Math.random = () => {
    count("mathRandom");
    return realRandom();
  };

  const { crypto, SubtleCrypto } = globalThis as unknown as Record<string, object | undefined>;
  const secrets: [object | undefined, string[]][] = [
    [crypto && (Object.getPrototypeOf(crypto) as object), ["getRandomValues", "randomUUID"]],
    [(SubtleCrypto as { prototype: object } | undefined)?.prototype, ["generateKey"]],
  ];
  for (const [owner, names] of secrets) {
    for (const name of names) {
      if (!owner) continue;
      const real = Reflect.get(owner, name) as unknown;
      if (typeof real !== "function") continue;
      Reflect.set(owner, name, function (this: unknown, ...args: unknown[]): unknown {
        count("mathRandom");
        return Reflect.apply(real as (...a: unknown[]) => unknown, this, args);
      });
    }
  }

  // 2026-01-01T00:00:00Z plus controlled time, so a date is plausible but fixed.
  const EPOCH = 1767225600000;
  let now = 0;
  let nextId = 1;
  const frames = new Map<number, (t: number) => void>();
  const timers = new Map<
    number,
    { due: number; every: number | null; depth: number; run: () => void }
  >();
  /** How many timers led to the code now running, each setting the next. */
  let depth = 0;
  /** As in the HTML standard, the sixth in a chain waits at least four milliseconds. */
  const clamp = (ms: number, chain: number) => (chain > 5 ? Math.max(ms, 4) : ms);
  const RealDate = Date;
  const controlled = options.clock === "controlled";
  page["Date"] = new Proxy(RealDate, {
    construct(target, args: unknown[], newTarget) {
      if (args.length === 0) {
        count("wallClock");
        args = [controlled ? EPOCH + now : RealDate.now()];
      }
      return Reflect.construct(target, args, newTarget) as object;
    },
    apply() {
      count("wallClock");
      return (controlled ? new RealDate(EPOCH + now) : new RealDate()).toString();
    },
    get(target, key, receiver) {
      if (key !== "now") return Reflect.get(target, key, receiver) as unknown;
      return () => {
        count("wallClock");
        return controlled ? EPOCH + now : RealDate.now();
      };
    },
  });

  // Otherwise `new (new Date().constructor)()` would reach the real clock.
  Reflect.set(RealDate.prototype, "constructor", page["Date"]);

  interface Zoned {
    toPlainDateTime(): unknown;
    toPlainDate(): unknown;
    toPlainTime(): unknown;
  }
  interface Instant {
    toZonedDateTimeISO(zone: unknown): Zoned;
  }
  const temporal = page["Temporal"] as
    | {
        Instant: { fromEpochMilliseconds(ms: number): Instant };
        Now: { instant(): Instant; timeZoneId(): string };
      }
    | undefined;
  if (temporal) {
    const { Now, Instant } = temporal;
    const real = Now.instant.bind(Now);
    const instant = () => {
      count("wallClock");
      return controlled ? Instant.fromEpochMilliseconds(Math.floor(EPOCH + now)) : real();
    };
    const zoned = (zone: unknown = Now.timeZoneId()) => instant().toZonedDateTimeISO(zone);
    Object.assign(Now, {
      instant,
      zonedDateTimeISO: zoned,
      plainDateTimeISO: (zone?: unknown) => zoned(zone).toPlainDateTime(),
      plainDateISO: (zone?: unknown) => zoned(zone).toPlainDate(),
      plainTimeISO: (zone?: unknown) => zoned(zone).toPlainTime(),
    });
  }

  /** Call `before` with the arguments, then the real function. */
  const watch = (
    owner: object | undefined,
    names: string[],
    input: "mathRandom" | "wallClock",
    applies: (args: unknown[]) => boolean = () => true,
  ) => {
    for (const name of names) {
      const real = owner && (Reflect.get(owner, name) as unknown);
      if (!owner || typeof real !== "function") continue;
      Reflect.set(owner, name, function (this: unknown, ...args: unknown[]): unknown {
        if (applies(args)) count(input);
        return Reflect.apply(real as (...a: unknown[]) => unknown, this, args);
      });
    }
  };
  const proto = (name: string) => (page[name] as { prototype: object } | undefined)?.prototype;
  // A blob address contains a random id.
  watch(page["URL"] as object, ["createObjectURL"], "mathRandom");
  // These read the real clock even when the rest of the page follows the controlled one.
  watch(
    proto("Performance"),
    ["mark", "measure", "toJSON", "getEntries", "getEntriesByType", "getEntriesByName"],
    "wallClock",
  );
  watch(
    Intl.DateTimeFormat.prototype,
    ["formatToParts"],
    "wallClock",
    ([date]) => date === undefined,
  );
  const wrapGetter = (
    owner: object | undefined,
    name: string,
    change: (real: unknown) => unknown,
  ) => {
    const found = owner && Object.getOwnPropertyDescriptor(owner, name);
    const real: unknown = found && Reflect.get(found, "get");
    if (!owner || typeof real !== "function") return;
    Object.defineProperty(owner, name, {
      ...found,
      get(this: object) {
        return change(Reflect.apply(real as () => unknown, this, []));
      },
    });
  };
  for (const [name, key] of [
    ["Performance", "timing"],
    ["AnimationTimeline", "currentTime"],
  ] as const)
    wrapGetter(proto(name), key, (value) => {
      count("wallClock");
      return value;
    });
  wrapGetter(Intl.DateTimeFormat.prototype, "format", (format) => (date?: unknown) => {
    if (date === undefined) count("wallClock");
    return (format as (d?: unknown) => string)(date);
  });
  const construct = (name: string, before: (args: unknown[]) => void) => {
    const real = page[name];
    if (typeof real !== "function") return;
    page[name] = new Proxy(real, {
      construct(target, args: unknown[], newTarget) {
        before(args);
        return Reflect.construct(target, args, newTarget) as object;
      },
    });
  };
  construct("File", ([, , bag]) => {
    if ((bag as { lastModified?: number } | undefined)?.lastModified === undefined)
      count("wallClock");
  });
  for (const name of ["Worker", "SharedWorker"])
    construct(name, () => {
      note("workers");
    });
  // These do not pass through request routing. The browser is started without a way out, so
  // they fail, and here they are recorded.
  const { href } = (globalThis as unknown as { location: { href: string } }).location;
  for (const name of ["WebSocket", "WebTransport"])
    construct(name, ([url]) => {
      let to = name;
      try {
        const { protocol, host } = new URL(String(url), href);
        to = `${protocol}//${host}`;
      } catch {
        // The constructor will refuse this address itself.
      }
      noteNetwork(to);
    });
  for (const name of ["RTCPeerConnection", "webkitRTCPeerConnection"])
    construct(name, () => {
      noteNetwork("webrtc");
    });

  const getter = (owner: object, name: string, wrapped: (real: () => number) => number) => {
    const found = Object.getOwnPropertyDescriptor(owner, name);
    const real: unknown = found && Reflect.get(found, "get");
    if (typeof real !== "function") throw new Error(`cannot watch ${name}`);
    Object.defineProperty(owner, name, {
      ...found,
      get(this: object) {
        return wrapped(() => Reflect.apply(real, this, []) as number);
      },
    });
  };
  const { Performance, Event: PageEvent } = globalThis as unknown as Record<
    string,
    { prototype: object }
  >;
  if (!Performance || !PageEvent) throw new Error("this page has no clock to watch");
  getter(Performance.prototype, "timeOrigin", (real) => {
    count("wallClock");
    return controlled ? EPOCH : real();
  });
  // Like performance.now, this is time since the page opened, so it follows the chosen clock.
  getter(PageEvent.prototype, "timeStamp", (real) => (controlled ? now : real()));

  let step = async (): Promise<void> => {
    throw new Error("frames can only be stepped with a controlled clock");
  };
  if (controlled) {
    page.performance.now = () => now;
    page["requestAnimationFrame"] = (run: (t: number) => void) => {
      frames.set(nextId, run);
      return nextId++;
    };
    page["cancelAnimationFrame"] = (id: number) => frames.delete(id);
    const timer =
      (repeats: boolean) =>
      (run: unknown, ms: unknown, ...args: unknown[]) => {
        if (typeof run !== "function") throw new TypeError("timers need a function");
        const asked = Math.max(repeats ? 1 : 0, Number(ms) || 0);
        const chain = depth + 1;
        const call = run as (...a: unknown[]) => void;
        timers.set(nextId, {
          due: now + clamp(asked, chain),
          every: repeats ? asked : null,
          depth: chain,
          run: () => {
            call(...args);
          },
        });
        return nextId++;
      };
    page["setTimeout"] = timer(false);
    page["setInterval"] = timer(true);
    page["clearTimeout"] = page["clearInterval"] = (id: number) => timers.delete(id);
    step = async () => {
      const end = now + 1000 / options.framesPerSecond;
      for (let guard = 0; ; guard++) {
        if (guard > 10_000) throw new Error("too many timers in one frame");
        const next = [...timers]
          .filter(([, t]) => t.due <= end)
          .sort((a, b) => a[1].due - b[1].due || a[0] - b[0])[0];
        if (!next) break;
        const [id, t] = next;
        now = Math.max(now, t.due);
        if (t.every === null) timers.delete(id);
        else t.due += clamp(t.every, ++t.depth);
        depth = t.depth;
        try {
          t.run();
        } finally {
          depth = 0;
        }
      }
      now = end;
      // One callback may cancel a later one. What they request belongs to the next frame.
      for (const id of [...frames.keys()]) {
        const run = frames.get(id);
        frames.delete(id);
        run?.(now);
      }
      await settle();
    };
  }
  Object.defineProperty(globalThis, "__lab", {
    value: Object.freeze({
      step,
      settle,
      openInput,
      used,
      graphics,
      alone,
      contextLost,
      libraryStartup,
      time: () => now,
    }),
  });
}
