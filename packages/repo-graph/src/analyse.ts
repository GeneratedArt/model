/**
 * Compatibility analysis. Each finding is computed from facts at one revision and cites every
 * line it depends on. When a step cannot be proven from source it is listed as unresolved.
 */
import { list, members, text, type Fact } from "./facts.ts";
import type { Graph } from "./link.ts";

export interface Locator {
  readonly path: string;
  readonly start: number;
  readonly end: number;
  /** What this location shows. */
  readonly shows: string;
}

export interface Finding {
  readonly id: string;
  readonly topic: string;
  readonly statement: string;
  readonly kind: "fact" | "inference" | "gap" | "conflict";
  readonly confidence: "low" | "medium" | "high";
  readonly evidence: readonly Locator[];
  readonly unresolved: readonly string[];
}

export interface AnalysedFile {
  readonly path: string;
  readonly source: string;
  readonly facts: readonly Fact[];
}

interface Located {
  readonly file: AnalysedFile;
  readonly fact: Fact;
}

function all(files: readonly AnalysedFile[], kind: Fact["kind"]): Located[] {
  return files.flatMap((file) =>
    file.facts.filter((f) => f.kind === kind).map((fact) => ({ file, fact })),
  );
}

function at({ file, fact }: Located, shows: string): Locator {
  return { path: file.path, start: fact.start, end: fact.end, shows };
}

/** `excluded` are paths that exist at the revision but were not read. */
export function analyse(
  graph: Graph,
  files: readonly AnalysedFile[],
  excluded: readonly { readonly path: string }[],
): Finding[] {
  return [
    ...queueContracts(graph, files),
    ...signals(files),
    ...renderUrls(files),
    ...relativeAssets(files),
    ...archivePins(files),
    ...workflows(files),
    ...environments(files),
    ...deployments(files),
    ...missingPaths(files, excluded),
    ...eventReplay(files),
    ...shadowedCalls(files),
  ].sort((a, b) => (a.id < b.id ? -1 : 1));
}

function queueContracts(graph: Graph, files: readonly AnalysedFile[]): Finding[] {
  const out: Finding[] = [];
  const byPath = new Map(files.map((f) => [f.path, f]));
  const consumers = all(files, "queue_consumer");
  for (const queue of [...graph.nodes.values()].filter((n) => n.kind === "queue")) {
    const produced = graph.edges.filter((e) => e.kind === "produces" && e.to === queue.id);
    const consumed = graph.edges.filter((e) => e.kind === "consumes" && e.to === queue.id);
    const sends = produced.flatMap((e) => {
      const file = byPath.get(e.path);
      return (file?.facts ?? [])
        .filter((f) => f.kind === "queue_send" && f.start === e.start)
        .map((fact) => ({
          file: file as AnalysedFile,
          fact,
          from: graph.nodes.get(e.from)?.name ?? e.path,
        }));
    });
    if (sends.length > 0 && consumed.length === 0) {
      out.push({
        id: `queue.no-consumer.${queue.name}`,
        topic: "queue",
        statement: `Queue "${queue.name}" has ${sends.length} producer call(s) but no worker in this revision declares a consumer for it. Messages sent there are not processed by code in this repository.`,
        kind: "fact",
        confidence: "high",
        evidence: sends.map((s) => at(s, `${s.from} sends type "${text(s.fact, "messageType")}"`)),
        unresolved: [
          "A consumer deployed from another repository or configured in the dashboard would not be visible here.",
        ],
      });
    }
    for (const edge of consumed) {
      const path = graph.nodes.get(edge.from)?.path;
      const file = path === undefined ? undefined : byPath.get(path);
      if (file === undefined) continue;
      const config = consumers.find((c) => c.file.path === edge.path && c.fact.name === queue.name);
      // Message types may be declared in a file the consumer imports.
      const imported = graph.edges
        .filter((e) => e.kind === "imports" && e.path === file.path && e.resolution === "resolved")
        .flatMap((e) => byPath.get(graph.nodes.get(e.to)?.path ?? "") ?? []);
      const variants = all([file, ...new Set(imported)], "record_type").filter(
        (v) => text(v.fact, "discriminant") !== "",
      );
      const guards = file.facts.filter((f) => f.kind === "guard_throw");
      for (const send of sends) {
        const type = text(send.fact, "messageType");
        const variant = variants.find((v) => text(v.fact, "discriminant") === type);
        if (variant === undefined) {
          const base = {
            id: `queue.unknown-type.${queue.name}.${type || "dynamic"}`,
            topic: "queue",
            evidence: [at(send, "producer payload")],
          };
          if (type === "" || variants.length === 0) {
            out.push({
              ...base,
              statement:
                type === ""
                  ? `${send.from} sends a type to "${queue.name}" that is computed at run time, so it was not matched with the consumer's message types.`
                  : `${send.from} sends type "${type}" to "${queue.name}". No message types were found for the consumer, so the two were not compared.`,
              kind: "gap",
              confidence: "high",
              unresolved: ["Whether producer and consumer agree on this message."],
            });
          } else {
            out.push({
              ...base,
              statement: `${send.from} sends type "${type}" to "${queue.name}". The message types found for the consumer do not include it.`,
              kind: "inference",
              confidence: "medium",
              unresolved: ["The consumer may handle this type without declaring it."],
            });
          }
          continue;
        }
        const sent = new Set(list(send.fact, "keys"));
        const open = send.fact.data["open"] === true;
        const required = members(variant.fact).filter((m) => !m.optional && !sent.has(m.name));
        const enforced = members(variant.fact).flatMap((m) => {
          if (!m.optional || sent.has(m.name)) return [];
          const guard = guards.find((g) => list(g, "fields").includes(m.name));
          return guard ? [{ member: m, guard }] : [];
        });
        for (const miss of open ? [] : required) {
          out.push({
            id: `queue.missing-field.${queue.name}.${type}.${miss.name}`,
            topic: "queue",
            statement: `${send.from} omits "${miss.name}", which the consumer's ${variant.fact.name} type requires.`,
            kind: "fact",
            confidence: "high",
            evidence: [
              at(send, "payload without the field"),
              {
                path: variant.file.path,
                start: miss.line,
                end: miss.line,
                shows: "required field",
              },
            ],
            unresolved: [],
          });
        }
        for (const { member, guard } of open ? [] : enforced) {
          const retries = config ? text(config.fact, "maxRetries") : "";
          const always = guard.data["always"] === true;
          const dlq = config ? text(config.fact, "deadLetterQueue") : "";
          const evidence: Locator[] = [
            at(send, `payload fields: ${[...sent].join(", ")}`),
            {
              path: variant.file.path,
              start: member.line,
              end: member.line,
              shows: `"${member.name}" is typed optional`,
            },
            {
              path: file.path,
              start: guard.start,
              end: guard.end,
              shows: `throws when "${member.name}" is absent`,
            },
          ];
          if (config) evidence.push(at(config, "retry limit and dead-letter queue"));
          out.push({
            id: `queue.guarded-field.${queue.name}.${type}.${member.name}`,
            topic: "preview",
            statement:
              `${send.from} never sends "${member.name}", but the consumer throws ${always ? "before doing any work when it is absent" : "when it is absent and that check is reached"}. ` +
              `${always ? `Every "${type}" job from this route therefore` : `A "${type}" job from this route that reaches the check`} fails${retries === "" ? "" : `, is retried up to ${retries} times`}${dlq === "" ? "" : ` and then goes to "${dlq}"`}. The type marks the field optional, so type checking cannot catch it.`,
            kind: always ? "fact" : "inference",
            confidence: always ? "high" : "medium",
            evidence,
            unresolved: [
              ...(always ? [] : [`Whether "${type}" jobs always reach the check.`]),
              "No queue, dead-letter or worker log was read, so this describes the code and not an observed failure.",
            ],
          });
        }
      }
      for (const variant of variants) {
        const type = text(variant.fact, "discriminant");
        if (
          sends.some(
            (s) => text(s.fact, "messageType") === type || text(s.fact, "messageType") === "",
          )
        )
          continue;
        out.push({
          id: `queue.no-producer.${queue.name}.${type}`,
          topic: "preview",
          statement: `The consumer of "${queue.name}" accepts "${type}" jobs, but nothing in this revision sends one. The ${variant.fact.name} path is unreachable from this repository.`,
          kind: "fact",
          confidence: "high",
          evidence: [at(variant, `${variant.fact.name} shape`)],
          unresolved: ["A producer outside this repository would not be visible here."],
        });
      }
    }
  }
  return out;
}

function signals(files: readonly AnalysedFile[]): Finding[] {
  const out: Finding[] = [];
  const emits = all(files, "message_emit");
  const listens = all(files, "message_listen");
  const globals = new Map<string, Located[]>();
  for (const write of all(files, "global_write")) {
    globals.set(write.fact.name, [...(globals.get(write.fact.name) ?? []), write]);
  }
  for (const [name, writers] of globals) {
    const [first, second] = writers;
    if (first === undefined || second === undefined || first.file.path === second.file.path)
      continue;
    // Only a conflict when both writers offer the same API under one name.
    const shared = list(first.fact, "keys").filter((k) => list(second.fact, "keys").includes(k));
    if (shared.length === 0) continue;
    const signalOf = (w: Located): Located | undefined =>
      emits.find((e) => e.file.path === w.file.path);
    const evidence: Locator[] = [];
    const described = writers.map((w) => {
      evidence.push(at(w, `assigns ${name} with ${list(w.fact, "keys").join(", ")}`));
      const signal = signalOf(w);
      if (signal) {
        evidence.push(at(signal, `emits ${text(signal.fact, "channel")} "${signal.fact.name}"`));
        const heard = listens.filter(
          (l) =>
            l.fact.name === signal.fact.name &&
            text(l.fact, "channel") === text(signal.fact, "channel"),
        );
        evidence.push(...heard.map((l) => at(l, `listens for "${l.fact.name}"`)));
        return `${w.file.path} signals ${text(signal.fact, "channel") === "message" ? "a window message" : "a DOM event"} named "${signal.fact.name}" (${heard.length === 0 ? "nothing in this revision listens for it" : `heard by ${heard.map((l) => l.file.path).join(", ")}`})`;
      }
      return `${w.file.path} emits no signal`;
    });
    const loader = all(files, "script_src").find((s) =>
      writers.some((w) => w.file.path.endsWith(s.fact.name.replace(/^\.\//, "/"))),
    );
    if (loader) evidence.push(at(loader, "page loads its own copy"));
    out.push({
      id: `global.conflict.${name}`,
      topic: "preview",
      statement: `${writers.length} files assign the global "${name}" with overlapping members (${shared.join(", ")}). ${described.join(". ")}. Whichever script runs last wins, so a page that loads its own copy after the injected one replaces the readiness signal the listener expects.`,
      kind: "conflict",
      confidence: "high",
      evidence,
      unresolved: ["The load order was not exercised by this analysis."],
    });
  }
  for (const listener of listens.filter((l) => text(l.fact, "channel") === "message")) {
    const fallback = listener.file.facts.find(
      (f) =>
        f.kind === "timer_fallback" &&
        f.scope === listener.fact.scope &&
        Math.abs(f.start - listener.fact.end) < 12,
    );
    if (fallback === undefined) continue;
    out.push({
      id: `signal.timeout-is-success.${listener.fact.name}`,
      topic: "preview",
      statement: `The wait for "${listener.fact.name}" also resolves after ${fallback.name.replaceAll("_", "")} ms. The code that follows cannot tell a ready page from one that never signalled, so a stored capture is not proof that the artwork finished.`,
      kind: "fact",
      confidence: "high",
      evidence: [
        at(listener, "readiness listener"),
        {
          path: listener.file.path,
          start: fallback.start,
          end: fallback.end,
          shows: "timer resolves the same promise",
        },
      ],
      unresolved: [],
    });
  }
  for (const nav of all(files, "browser_navigation")) {
    if (nav.fact.data["responseUsed"] !== false) continue;
    if (!nav.file.facts.some((f) => f.kind === "render_url")) continue;
    out.push({
      id: `navigation.status-ignored.${nav.file.path}`,
      topic: "preview",
      statement: `${nav.file.path} opens the page as a top-level document and discards the navigation response. An HTTP 4xx or 5xx body from the renderer would be captured and stored like artwork.`,
      kind: "inference",
      confidence: "high",
      evidence: [at(nav, "response is not assigned or checked")],
      unresolved: [
        "Relies on page.goto resolving for HTTP error statuses, which is library behaviour outside this repository.",
      ],
    });
  }
  return out;
}

/** Literal query values checked against the validator that the receiving route applies. */
function renderUrls(files: readonly AnalysedFile[]): Finding[] {
  const out: Finding[] = [];
  const validators = all(files, "validator");
  for (const url of all(files, "render_url")) {
    const query = url.fact.name.split("?")[1] ?? "";
    for (const part of query.split("&")) {
      const [key = "", value = ""] = part.split("=");
      if (value === "" || /[${}]/.test(value)) continue;
      const rule = validators.find(
        (v) =>
          v.fact.name === key &&
          v.file.facts.some((f) => f.kind === "route" && f.name === "/render"),
      );
      const pattern = rule ? /^\/(.*)\/([a-z]*)$/.exec(text(rule.fact, "pattern")) : null;
      if (!rule || pattern?.[1] === undefined || pattern[1].length > 200 || value.length > 200)
        continue;
      if (new RegExp(pattern[1], pattern[2]).test(value)) continue;
      out.push({
        id: `url.rejected.${url.file.path}.${key}`,
        topic: "preview",
        statement: `${url.file.path} requests the renderer with ${key}=${value}. The renderer only accepts values matching ${text(rule.fact, "pattern")}, so this request is answered with "invalid ${key}" (HTTP 400) instead of artwork.`,
        kind: "fact",
        confidence: "high",
        evidence: [at(url, "literal value in the URL"), at(rule, "validator")],
        unresolved: [],
      });
    }
  }
  return out;
}

function relativeAssets(files: readonly AnalysedFile[]): Finding[] {
  const out: Finding[] = [];
  for (const upstream of all(files, "upstream_document")) {
    const routes = upstream.file.facts.filter(
      (f) => f.kind === "route" && f.name !== "/" && f.name !== "/health",
    );
    const [route] = routes;
    if (routes.length !== 1 || route === undefined || /<base\b/i.test(upstream.file.source))
      continue;
    for (const page of files.filter((f) => /(^|\/)art-template\/index\.html$/.test(f.path))) {
      const scripts = page.facts.filter(
        (f) => f.kind === "script_src" && f.data["relative"] === true,
      );
      const [first, last] = [scripts[0], scripts.at(-1)];
      if (first === undefined || last === undefined) continue;
      out.push({
        id: `renderer.relative-assets.${page.path}`,
        topic: "preview",
        statement: `The renderer returns only the bundle's index.html from its own "${route.name}" address and adds no <base>. ${page.path} loads ${scripts.length} scripts by relative path, so a browser asks the renderer for them, and it answers 404 for every path except "${route.name}". The template's library, SDK and sketch would not load.`,
        kind: "inference",
        confidence: "high",
        evidence: [
          at(upstream, "only index.html is fetched"),
          {
            path: upstream.file.path,
            start: route.start,
            end: Math.min(route.end + 2, upstream.file.source.trimEnd().split("\n").length),
            shows: "every other path is 404",
          },
          { path: page.path, start: first.start, end: last.end, shows: "relative script tags" },
        ],
        unresolved: [
          "A route or rewrite configured outside this repository could serve these paths.",
        ],
      });
    }
  }
  return out;
}

function archivePins(files: readonly AnalysedFile[]): Finding[] {
  const upstream = all(files, "upstream_document")[0];
  const pin = all(files, "http_call").find((c) => c.fact.name.includes("pinFileToIPFS"));
  const zip = all(files, "workflow_step").find(
    (s) => /\bzip -r\b/.test(text(s.fact, "run")) && s.file.path.endsWith("release.yml"),
  );
  if (!upstream || !pin || !zip) return [];
  return [
    {
      id: "bundle.archive-not-directory",
      topic: "preview",
      statement:
        "The release job zips the bundle and uploads that one file for pinning, while the renderer reads <cid>/index.html as if the CID were a directory. A CID for a zip file has no index.html beneath it, so the renderer would answer 502.",
      kind: "inference",
      confidence: "medium",
      evidence: [
        at(zip, "bundle is zipped"),
        at(pin, "the zip is uploaded as a single file"),
        at(upstream, "CID is read as a directory"),
      ],
      unresolved: [
        "No pinned CID was fetched. Pinning-service or gateway behaviour that unpacks archives would change this.",
      ],
    },
  ];
}

function workflows(files: readonly AnalysedFile[]): Finding[] {
  return all(files, "workflow").flatMap((flow) => {
    const keys = list(flow.fact, "unknownKeys");
    const line = flow.fact.data["unknownKeyLine"];
    if (keys.length === 0 || typeof line !== "number") return [];
    return [
      {
        id: `workflow.invalid.${flow.file.path}`,
        topic: "release",
        statement: `${flow.file.path} parses with unexpected top-level key(s) ${keys.join(", ")}. A multi-line string leaves the indented block at line ${line}, so those lines become workflow keys and the shell command before them is cut short. GitHub rejects unknown top-level keys, so the release job would not run and no bundle CID would be published.`,
        kind: "inference" as const,
        confidence: "high" as const,
        evidence: [
          {
            path: flow.file.path,
            start: Math.max(1, line - 4),
            end: Math.min(line + keys.length - 1, flow.fact.end),
            shows: "block ends early",
          },
        ],
        unresolved: ["The workflow was parsed locally and was not submitted to GitHub."],
      },
    ];
  });
}

/** Bindings, queue consumers and vars are all non-inheritable keys in a Wrangler file. */
function environments(files: readonly AnalysedFile[]): Finding[] {
  return all(files, "worker_env").flatMap((env) => {
    const name = env.fact.name;
    const declared = env.file.facts.filter(
      (f) =>
        f.kind === "queue_consumer" ||
        (f.kind === "worker_binding" && text(f, "bindingType") !== "assets"),
    );
    const label = (f: Fact): string =>
      f.kind === "queue_consumer" ? `consumer ${f.name}` : f.name;
    const own = new Set(declared.filter((f) => text(f, "environment") === name).map(label));
    const lost = declared.filter((f) => text(f, "environment") === "" && !own.has(label(f)));
    const [first, last] = [lost[0], lost.at(-1)];
    if (first === undefined || last === undefined) return [];
    const worker = env.file.facts.find((f) => f.kind === "worker")?.name ?? env.file.path;
    return [
      {
        id: `config.env-bindings.${worker}.${name}`,
        topic: "configuration",
        statement: `${worker} declares ${lost.map(label).join(", ")} only at the top level, and [env.${name}] does not repeat them. Wrangler does not inherit bindings or vars into named environments, so a deploy with --env ${name} would lack them.`,
        kind: "inference" as const,
        confidence: "high" as const,
        evidence: [
          at(env, `[env.${name}]`),
          { path: env.file.path, start: first.start, end: last.end, shows: "top-level only" },
        ],
        unresolved: [
          "The inheritance rule comes from Cloudflare's Wrangler documentation, not from this repository.",
          "The deploy command and the live Worker configuration are not in this repository.",
        ],
      },
    ];
  });
}

/** A classic script that declares a top-level constant and then calls the global it hides. */
function shadowedCalls(files: readonly AnalysedFile[]): Finding[] {
  return files
    .filter((f) => f.path.endsWith(".js") && !f.facts.some((x) => x.kind === "import"))
    .flatMap((file) =>
      file.facts
        .filter((f) => f.kind === "symbol" && f.data["notCallable"] === true)
        .flatMap((declared) => {
          const call = file.facts.find((f) => f.kind === "call" && f.name === declared.name);
          if (!call) return [];
          const ready = file.facts.find(
            (f) =>
              f.kind === "call" &&
              /\.preview$/.test(f.name) &&
              f.scope === call.scope &&
              f.start > call.start,
          );
          return [
            {
              id: `script.shadowed-call.${file.path}.${declared.name}`,
              topic: "preview",
              statement: `${file.path} declares a top-level "${declared.name}" value and later calls ${declared.name}() as a function. The declaration hides any library function of that name, so the call throws a TypeError${ready ? ` before ${ready.name}() is reached and the page never signals that it is ready` : ""}.`,
              kind: "inference" as const,
              confidence: "high" as const,
              evidence: [
                {
                  path: file.path,
                  start: declared.start,
                  end: declared.end,
                  shows: "value declared",
                },
                {
                  path: file.path,
                  start: call.start,
                  end: call.end,
                  shows: "called as a function",
                },
                ...(ready
                  ? [
                      {
                        path: file.path,
                        start: ready.start,
                        end: ready.end,
                        shows: "never reached",
                      },
                    ]
                  : []),
              ],
              unresolved: [],
            },
          ];
        }),
    );
}

function deployments(files: readonly AnalysedFile[]): Finding[] {
  const records = all(files, "deployment");
  const zero = all(files, "worker_binding").filter((b) =>
    /^0x0{40}$/.test(text(b.fact, "resource")),
  );
  const empty = records.filter((r) => list(r.fact, "contracts").every((c) => c.endsWith("=null")));
  if (records.length === 0 || empty.length !== records.length) return [];
  return [
    {
      id: "deployment.no-address",
      topic: "deployment",
      statement: `No deployed contract address is recorded at this revision. ${empty.map((r) => `${text(r.fact, "network")} (chain ${r.fact.name})`).join(" and ")} list every contract as null${zero.length > 0 ? `, and ${zero.map((z) => z.fact.name).join(", ")} is the zero address in the worker configuration` : ""}.`,
      kind: "gap",
      confidence: "high",
      evidence: [
        ...empty.map((r) => at(r, "null addresses")),
        ...zero.map((z) => at(z, "zero address placeholder")),
      ],
      unresolved: ["Whether a contract exists on chain cannot be answered from this repository."],
    },
  ];
}

/** Comments and docs that name a worker or workflow this revision does not contain. */
function missingPaths(
  files: readonly AnalysedFile[],
  excluded: readonly { readonly path: string }[],
): Finding[] {
  const known = new Set([...files, ...excluded].map((f) => f.path));
  const exists = (path: string): boolean =>
    known.has(path) || [...known].some((k) => k.startsWith(`${path}/`) || k.endsWith(`/${path}`));
  const mentions = new Map<string, Locator[]>();
  for (const file of files) {
    if (file.path.startsWith("templates/")) continue;
    file.source.split("\n").forEach((line, index) => {
      for (const m of line.matchAll(
        /(?<![\w/.-])(\.github\/workflows\/[\w-]+\.ya?ml|workers\/[a-z][\w-]*)/g,
      )) {
        const path = m[1] ?? "";
        if (exists(path)) continue;
        mentions.set(path, [
          ...(mentions.get(path) ?? []),
          { path: file.path, start: index + 1, end: index + 1, shows: `names ${path}` },
        ]);
      }
    });
  }
  return [...mentions].map(([path, evidence]) => ({
    id: `docs.missing-path.${path}`,
    topic: "documentation",
    statement: `${path} is named in ${[...new Set(evidence.map((e) => e.path))].join(", ")} but does not exist at this revision.`,
    kind: "fact" as const,
    confidence: "high" as const,
    evidence,
    unresolved: [],
  }));
}

function eventReplay(files: readonly AnalysedFile[]): Finding[] {
  return all(files, "sql").flatMap((write) => {
    const statement = text(write.fact, "statement");
    const counter = /SET\s+(\w+)\s*=\s*\1\s*\+\s*1/i.exec(statement);
    const insert = write.file.facts.find(
      (f) =>
        f.kind === "sql" &&
        f.scope === write.fact.scope &&
        /ON CONFLICT/i.test(text(f, "statement")),
    );
    if (text(write.fact, "access") !== "write" || !counter || !insert) return [];
    const between = write.file.source.split("\n").slice(insert.end, write.fact.start - 1);
    // A check on the way may already prevent the double count, and its meaning is not known.
    if (between.some((l) => /\b(?:if|return|continue|break|throw|switch)\b|\?[^.]/.test(l)))
      return [];
    return [
      {
        id: `replay.counter.${write.fact.name}.${counter[1] ?? ""}`,
        topic: "indexer",
        statement: `${write.fact.scope ?? write.file.path} upserts rows idempotently but then increments ${write.fact.name}.${counter[1] ?? ""} unconditionally. Processing the same log twice leaves one row and counts it twice.`,
        kind: "fact" as const,
        confidence: "high" as const,
        evidence: [
          {
            path: write.file.path,
            start: insert.start,
            end: insert.end,
            shows: "idempotent upsert",
          },
          at(write, "unconditional increment"),
        ],
        unresolved: ["No replay was run."],
      },
    ];
  });
}
