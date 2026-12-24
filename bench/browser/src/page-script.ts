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
  /** A frame inside the page reports to the page, because the frame may be gone by the end. */
  const shared = (() => {
    try {
      const above = (globalThis as unknown as { parent: { __lab?: { used: typeof own } } }).parent;
      return above.__lab?.used;
    } catch {
      return undefined; // Another origin. Such a page has no route to load here.
    }
  })();
  const own = { mathRandom: 0, wallClock: 0, workers: 0 };
  const used = shared ?? own;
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
      options.libraries.includes(decodeURIComponent(new URL(source).pathname.slice(1)));
    if (!starting && input === "mathRandom" && callerMakesIds()) {
      libraryStartup.ids++;
      return;
    }
    (starting ? libraryStartup : used)[input]++;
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
  const timers = new Map<number, { due: number; every: number | null; run: () => void }>();
  const RealDate = Date;
  const controlled = options.clock === "controlled";
  page["Date"] = new Proxy(RealDate, {
    construct(target, args: unknown[], newTarget) {
      if (args.length > 0) return Reflect.construct(target, args, newTarget) as object;
      count("wallClock");
      return controlled ? new RealDate(EPOCH + now) : new RealDate();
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
  for (const name of ["Worker", "SharedWorker"]) construct(name, () => used.workers++);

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
        const wait = Math.max(repeats ? 1 : 0, Number(ms) || 0);
        const call = run as (...a: unknown[]) => void;
        timers.set(nextId, {
          due: now + wait,
          every: repeats ? wait : null,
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
        else t.due += t.every;
        t.run();
      }
      now = end;
      const due = [...frames.values()];
      frames.clear();
      for (const run of due) run(now);
      await settle();
    };
  }
  Object.defineProperty(globalThis, "__lab", {
    value: Object.freeze({ step, settle, openInput, used, libraryStartup, time: () => now }),
  });
}
