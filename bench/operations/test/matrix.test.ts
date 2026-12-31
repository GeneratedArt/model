import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  compareWithMatrix,
  decide,
  extractRoutes,
  loadMatrix,
  PERSONAS,
  renderMatrix,
  type Actor,
  type Resource,
  type Route,
} from "../src/index.ts";

const matrix = loadMatrix();
const route = (name: string): Route => {
  const found = matrix.routes.find((r) => r.route === name);
  assert.ok(found, name);
  return found;
};
const resource: Resource = { ownerId: "u-other", ownerWallet: "0xff", state: "draft" };

/** Written by hand from the source, for a caller who does not own the resource. */
const EXPECTED: Record<string, string> = {
  // anonymous, collector, artist, gallery, curator, steward, service
  "GET /me": "401 200 200 200 200 200 401",
  "PATCH /artists/:slug": "401 403 403 403 200 200 401",
  "POST /artists/:slug/approve": "401 403 403 403 200 200 401",
  "POST /projects": "401 403 200 200 200 200 401",
  "POST /projects/:slug/submit": "401 403 403 403 403 403 401",
  "POST /projects/:slug/approve": "401 403 403 403 200 200 401",
  "POST /projects/:slug/publish": "403 403 403 403 403 403 200",
  "POST /projects/:slug/archive": "401 403 403 403 200 200 401",
  "POST /projects/:slug/preview": "401 403 403 403 200 200 401",
  "POST /editions/:id/request-physical": "401 403 403 403 403 403 401",
  "POST /galleries": "401 403 403 403 403 200 401",
  "POST /galleries/:slug/exhibitions": "401 403 403 403 200 200 401",
};

test("each guarded route gives the expected answer to every persona", () => {
  for (const [name, expected] of Object.entries(EXPECTED)) {
    const r = route(name);
    const target = { ...resource, state: r.states?.[0] ?? "draft" };
    const got = Object.values(PERSONAS).map((actor) => {
      const v = decide(r, actor, target);
      return v.allow ? 200 : v.status;
    });
    assert.equal(got.join(" "), expected, name);
  }
  const open = matrix.routes.filter((r) => r.guard === "anonymous").map((r) => r.route);
  assert.equal(open.length + Object.keys(EXPECTED).length + 1, matrix.routes.length);
});

test("an owner passes only for an exact match, and a missing owner never matches", () => {
  const submit = route("POST /projects/:slug/submit");
  const artist = PERSONAS["artist"] as Actor;
  assert.equal(decide(submit, artist, { ...resource, ownerId: "u-artist" }).allow, true);
  assert.equal(decide(submit, artist, { ...resource, ownerId: null }).allow, false);
  const noId: Actor = { ...artist, id: null };
  assert.deepEqual(decide(submit, noId, { ...resource, ownerId: null }), {
    allow: false,
    status: 401,
    at: "guard",
  });
  const physical = route("POST /editions/:id/request-physical");
  assert.equal(decide(physical, artist, { ...resource, ownerWallet: "0xa0" }).allow, true);
  const noWallet = { ...artist, wallet: null };
  assert.equal(decide(physical, noWallet, { ...resource, ownerWallet: null }).allow, false);
});

test("an absent or invented role gives no more than a collector", () => {
  const create = route("POST /projects");
  for (const role of [null, "admin", "constructor"]) {
    const actor = { ...PERSONAS["artist"], role } as Actor;
    assert.equal(decide(create, actor, null).allow, false, String(role));
  }
});

test("state and existence are checked after permission", () => {
  const approve = route("POST /projects/:slug/approve");
  const curator = PERSONAS["curator"] as Actor;
  assert.deepEqual(decide(approve, curator, resource), { allow: false, status: 409, at: "state" });
  assert.deepEqual(decide(approve, curator, null), { allow: false, status: 404, at: "resource" });
  const anonymous = PERSONAS["anonymous"] as Actor;
  assert.deepEqual(decide(approve, anonymous, null), { allow: false, status: 401, at: "guard" });
});

const ENTRY = "app/src/index.ts";
const source = (routes: string, extra = "") =>
  new Map([
    [
      ENTRY,
      `import { Hono } from "hono"; import { a } from "./routes/a";\nconst app = new Hono<{ B: Env }>();\napp.get("/", (c) => c);\napp.route("/a", a);\n${extra}${extra.includes("export default") ? "" : "\nexport default app;"}`,
    ],
    ["app/src/routes/a.ts", `import { Hono } from "hono"; export const a = new Hono();\n${routes}`],
  ]);

test("the extractor reads mounts, verbs and guards", () => {
  const found = extractRoutes(
    ENTRY,
    source(
      `a.get("/", async (c) => c);\na.post("/:id", requireRole("curator"), async (c) => c);\na.put("/x", requireInternal, async (c) => c);`,
    ),
  );
  assert.deepEqual(found.unresolved, []);
  assert.deepEqual(
    found.routes.map((r) => `${r.route} ${r.guard} ${r.line}`),
    [
      "GET / anonymous 3",
      "GET /a anonymous 2",
      "POST /a/:id role:curator 3",
      "PUT /a/x internal 4",
    ],
  );
});

test("a registration that cannot be read is reported, never dropped", () => {
  const h = "async (c) => c";
  const unknown = "app used in an unknown way";
  const cases: [string, string, string][] = [
    [`a.get(PATH, ${h});`, "", "path is not a literal"],
    [`a.get(\`/\${x}\`, ${h});`, "", "path is not a literal"],
    ['a.get("/x", handler);', "", "handler not recognised"],
    [`a.get("/x", customGuard, ${h});`, "", "guard not recognised"],
    [
      `a.get("/x", (c, next) => requireRole("steward")(c, next), ${h});`,
      "",
      "guard not recognised",
    ],
    [`a.get("/x", requireAuth, requireInternal, ${h});`, "", "guard not recognised"],
    [`a.get("/x", requireRole(ROLE), ${h});`, "", "guard not recognised"],
    [`a.all("/x", ${h});`, "", "all registration"],
    [`a.on("GET", "/x", ${h});`, "", "on registration"],
    ['a.use("*", open);', "", "use registration"],
    ['a.route("/b", b);', "", "route registration"],
    [`a["post"]("/x", ${h});`, "", unknown],
    [`a.post(P + "/h", ${h});`, "", "path is not a literal"],
    [`a.post(paths.h, ${h});`, "", "path is not a literal"],
    [`a?.delete("/x", ${h});`, "", unknown],
    [`a.get("/x", ${h}).post("/y", ${h});`, "", unknown],
    [`if (FLAG) a.get("/x", ${h});`, "", unknown],
    ["const b = a;", "", unknown],
    ["const { get } = a;", "", unknown],
    ["register(a);", "", unknown],
    ["export { a as other };", "", unknown],
    ["const b = new Hono();", "", "another Hono app"],
    [`new Hono().get("/x", ${h});`, "", "another Hono app"],
    ["a.get(;", "", "file does not parse"],
    ["a.notFound((c) => c);", "", "notFound in a mounted module"],
    ['import * as h from "hono"; new h.Hono();', "", "another Hono app"],
    ['import * as h from "hono";', "", "Hono is not imported by name"],
    ['import h from "hono"; new h["Hono"]();', "", "another Hono app"],
    ['import { Hono } from "./mine";', "", "Hono from another module"],
    ["", `a.get("/late", ${h});`, "a mounted app has another use"],
    [
      "",
      'import { a as r2 } from "./routes/a"; r2.get("/x", h);',
      "a mounted module is imported again",
    ],
    [
      "",
      'import * as r from "./routes/a.ts"; r.a.get("/x", h);',
      "a mounted module is imported again",
    ],
    ["", '(await import("./routes/a")).a.get("/x", h);', "a mounted module is imported again"],
    ["", 'import { a as r } from "./routes//a";', "a mounted module is imported again"],
    ["", 'import { a as r } from "./routes/%61";', "a mounted module is imported again"],
    ["", "require(P).a.get('/x', h);", "import is not a literal"],
    ["", "(await import(P)).a.get('/x', h);", "import is not a literal"],
    ["a.onError((c) => c);", "", "onError in a mounted module"],
    ['import tiny from "hono/tiny";', "", "Hono is not imported by name"],
    ["", "register(a);", "a mounted app has another use"],
    ["", "export default { fetch: other };", "the app is not the default export"],
    ["", 'app.route("/b", b);', "mounted module not found"],
    ["", "app.route(P, a);", "mount is not a literal"],
    ["", 'app.route("/b", a).route("/c", a);', unknown],
  ];
  for (const [routes, extra, why] of cases) {
    const found = extractRoutes(ENTRY, source(routes, extra)).unresolved.map((u) => u.why);
    assert.ok(found.includes(why), `${routes}${extra}: ${found.join()}`);
  }
  for (const init of ['new Hono().basePath("/v1")', "new Hono({ strict: false })", "make()"]) {
    const files = source("").set("app/src/routes/a.ts", `export const a = ${init};`);
    assert.ok(extractRoutes(ENTRY, files).unresolved.length > 0, init);
  }
  const twice = source("").set(
    ENTRY,
    `import { Hono } from "hono"; import { a, a as z } from "./routes/a";
const app = new Hono(); app.route("/a", a); z.get("/x", ${h}); export default app;`,
  );
  assert.deepEqual(
    extractRoutes(ENTRY, twice).unresolved.map((u) => u.why),
    ["imported twice"],
  );
  const helper = source("").set("app/src/lib/h.ts", 'import { a } from "../routes/a.js";');
  assert.deepEqual(extractRoutes(ENTRY, helper).unresolved, [
    { file: "app/src/lib/h.ts", line: 1, why: "a mounted module is imported again" },
  ]);
  const typed = source("").set(
    "app/src/lib/h.ts",
    'import type { A } from "../routes/a"; type B = import("../routes/a").B; const x = "./%";',
  );
  assert.deepEqual(extractRoutes(ENTRY, typed).unresolved, []);
  const silent = extractRoutes(ENTRY, source("", "app.notFound(serve);"));
  assert.deepEqual([silent.unresolved, silent.fallbacks], [[], [{ file: ENTRY, line: 5 }]]);
  assert.equal(extractRoutes(ENTRY, new Map()).unresolved.length, 1);
  // Valid ways to write the accepted form.
  const forms = extractRoutes(
    ENTRY,
    source(
      `a.get<Env>('/x', async (c) => c);\na\n  ./* c */delete(\`/y\`, async (c) => c);\n// a.put("/z", async (c) => c);\nconst note = 'a.put("/z", h)';`,
      'app\n  .route ("/b", a);',
    ),
  );
  assert.deepEqual(forms.unresolved, []);
  assert.deepEqual(
    forms.routes.map((r) => r.route),
    ["GET /", "GET /a/x", "DELETE /a/y", "GET /b/x", "DELETE /b/y"],
  );
  const renamed = source("").set(
    "app/src/routes/a.ts",
    "const b = new Hono();\nexport { b as a };",
  );
  assert.ok(extractRoutes(ENTRY, renamed).unresolved.some((u) => u.why.includes("not declared")));
  const used = extractRoutes(ENTRY, source("", 'app.use("*", loadSession);'));
  assert.deepEqual([used.unresolved, used.middleware], [[], ['5 app.use("*", loadSession);']]);
});

test("drift between the source and the table is named", () => {
  const found = {
    routes: matrix.routes.map((r) => ({ ...r, guard: r.guard })),
    unresolved: [],
    fallbacks: [],
    middleware: matrix.middleware,
  };
  assert.deepEqual(compareWithMatrix(matrix, found), []);
  const [first, second, ...rest] = found.routes;
  assert.ok(first && second);
  const changed = {
    unresolved: [{ file: "x.ts", line: 3, why: "all registration" }],
    fallbacks: [],
    middleware: matrix.middleware.slice(1),
    routes: [
      { ...second, guard: "session" },
      ...rest,
      { route: "DELETE /new", guard: "anonymous", file: "x.ts", line: 1 },
    ],
  };
  assert.deepEqual(compareWithMatrix(matrix, changed), [
    "unresolved x.ts:3 all registration",
    `missing in source: ${first.route}`,
    `guard changed: ${second.route}`,
    "middleware changed",
    "not reviewed: DELETE /new",
  ]);
});

test("the README table comes from the matrix", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  assert.ok(readme.includes(renderMatrix(matrix)));
});

test("preview requires the project owner or review role and an available release state", () => {
  const preview = route("POST /projects/:slug/preview");
  const owner = PERSONAS["artist"] as Actor;
  const curator = PERSONAS["curator"] as Actor;
  const owned = { ...resource, ownerId: owner.id, state: "live" };
  assert.equal(decide(preview, owner, owned).allow, true);
  assert.deepEqual(decide(preview, owner, { ...owned, state: "draft" }), {
    allow: false,
    status: 409,
    at: "state",
  });
  assert.equal(decide(preview, curator, { ...resource, state: "approved" }).allow, true);
});
