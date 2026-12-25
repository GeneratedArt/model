import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { MANIFEST } from "../../../src/core/operations/index.ts";
import { INCIDENTS } from "../../../src/guide/runbooks/incidents.ts";
import { checkInstructions } from "../../../src/guide/runbooks/instructions.ts";
import { findLeaks } from "../../../src/qualification/mock/index.ts";

const DIR = new URL("../../../src/guide/runbooks/", import.meta.url);
const ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));
const pages = readdirSync(DIR).filter((name) => name.endsWith(".md"));
const read = (name: string): string => readFileSync(new URL(name, DIR), "utf8");
const prose = (page: string): string => page.replaceAll(/^```.*?^```/gmsu, "");
const checkedAt = (page: string): number =>
  Date.parse(/<!-- checked (\S+) -->/u.exec(page)?.[1] ?? "");
/** The anchor that GitHub makes of a heading. */
const anchors = (page: string): string[] =>
  [...prose(page).matchAll(/^#+ (.+)$/gmu)].map(([, title = ""]) =>
    title
      .toLowerCase()
      .replaceAll(/[^\p{L}\p{N} _-]/gu, "")
      .replaceAll(" ", "-"),
  );

for (const incident of INCIDENTS)
  test(`incident ${incident.id}`, async () => {
    const { checks, evidence, changes, operations } = await incident.play();
    assert.ok(checks.length >= 2);
    for (const { what, holds } of checks) assert.ok(holds, what);
    assert.deepEqual(findLeaks(evidence, "alpha"), []);
    for (const id of operations) MANIFEST.get(id);
    const mayChange = [
      ...["revoked-scope", "partial-state", "rollback-unavailable", "answer-lost"],
      ...["emergency-stop", "somebody-else"],
    ].includes(incident.id);
    assert.equal(changes > 0, mayChange, "a change nobody expected, or none");
    const [file = "", anchor = ""] = incident.runbook.split("#");
    assert.ok(anchors(read(file)).includes(anchor), incident.runbook);
    assert.ok(read("README.md").includes(`\`${incident.id}\``), "the list in the README");
  });

test("the incidents that the issue asks for are there, and the answer is not always the same", () => {
  const ids = INCIDENTS.map(({ id }) => id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.length >= 10);
  for (const id of [
    ...["expired-credential", "revoked-scope", "partial-state", "rollback-unavailable"],
    ...["leaked-log", "stale-instructions"],
  ])
    assert.ok(ids.includes(id), id);
  for (const letter of ["a", "b", "c"])
    assert.ok(INCIDENTS.filter(({ right }) => right === letter).length >= 3, letter);
});

test("stopping lets nothing more through, however often one tries", async () => {
  const stop = INCIDENTS.find(({ id }) => id === "emergency-stop")!;
  const first = await stop.play();
  assert.equal(first.changes, 1);
  assert.deepEqual(await stop.play(), first, "the exercise is the same each time");
});

test("every name, link and command in the runbooks leads somewhere", () => {
  const { scripts } = JSON.parse(readFileSync(`${ROOT}package.json`, "utf8")) as {
    scripts: Record<string, string>;
  };
  assert.ok(pages.length >= 7);
  for (const name of pages) {
    const page = read(name);
    assert.deepEqual(checkInstructions(page, { now: checkedAt(page) }), [], name);
    for (const [, link = ""] of prose(page).matchAll(/\]\(([^)]+)\)/gu)) {
      if (link.startsWith("https://")) {
        const host = new URL(link).hostname;
        assert.ok(["github.com", "developers.cloudflare.com"].includes(host), link);
        continue;
      }
      const [file = "", anchor] = link.split("#");
      const target = new URL(file === "" ? name : file, DIR);
      assert.ok(existsSync(target), `${name}: ${link}`);
      if (anchor !== undefined)
        assert.ok(anchors(readFileSync(target, "utf8")).includes(anchor), `${name}: ${link}`);
    }
    for (const [, block = ""] of page.matchAll(/^```bash\n(.*?)^```/gmsu))
      for (const [program, first = ""] of block
        .trim()
        .split("\n")
        .map((line) => line.split(" ")))
        if (program === "node") assert.ok(existsSync(`${ROOT}${first}`), first);
        else assert.ok(program === "pnpm" && (first === "install" || first in scripts), block);
  }
});

test("a page with wrong names, without a date or too old is found", () => {
  const now = Date.parse("2026-12-24T12:00:00.000Z");
  const check = (text: string, date = "2026-12-24") =>
    checkInstructions(`<!-- checked ${date} -->\n${text}\n`, { now });
  assert.deepEqual(check("`zones.list`, `rate_limited`, `real_read`, `zones`"), []);
  assert.deepEqual(check("`zones.list_all` `zones.list_all`"), ["unknown: zones.list_all"]);
  assert.deepEqual(check("`approval_missing`"), ["unknown: approval_missing"]);
  assert.deepEqual(check("`get_everything`"), ["unknown: get_everything"]);
  assert.deepEqual(check("", "2026-09-25"), []);
  assert.deepEqual(check("", "2026-09-24"), ["not checked for 90 days"]);
  assert.deepEqual(check("", "2026-12-25"), ["checked in the future"]);
  assert.deepEqual(check("", "2026-13-45"), ["no date"]);
  assert.deepEqual(checkInstructions("# Page\n", { now }), ["no date"]);
});

test("the list of operations that are off is the one in the manifest", () => {
  const section = read("risks.md").split("## Operations that are off")[1]?.split("\n## ")[0] ?? "";
  const listed = [...section.matchAll(/^\| `([^`]+)`/gmu)].map(([, id]) => id).sort();
  const off = MANIFEST.list()
    .filter(({ descriptor }) => descriptor.disabledReason !== null)
    .map(({ descriptor }) => descriptor.id)
    .sort();
  assert.deepEqual(listed, off);
});

test("nothing private is in the pages", () => {
  for (const name of pages) {
    const page = read(name);
    assert.doesNotMatch(
      page,
      /\b[0-9a-f]{32}\b|drive\.google|docs\.google|Bearer |\S@\S+\.\S/u,
      name,
    );
    assert.deepEqual(findLeaks(page, null), [], name);
  }
});

test("the command plays from a clean checkout and tells right from wrong", async () => {
  const script = "packages/cloudflare/src/guide/runbooks/exercise.ts";
  const run = (...args: string[]) =>
    promisify(execFile)(process.execPath, ["--no-warnings", script, ...args], {
      cwd: ROOT,
      env: {},
    }).then(
      ({ stdout }) => ({ code: 0, stdout }),
      (error: unknown) => error as { code: number; stdout: string },
    );
  const [all, question, right, wrong, unknown] = await Promise.all([
    run(),
    run("emergency-stop"),
    run("emergency-stop", "a"),
    run("emergency-stop", "b"),
    run("no-such"),
  ]);
  const count = String(INCIDENTS.length);
  assert.equal(all.code, 0);
  assert.match(all.stdout, new RegExp(`${count} of ${count} behave as described`, "u"));
  assert.ok(all.stdout.includes(MANIFEST.digest));
  assert.equal(all.stdout.split("evidenceClass: synthetic").length - 1, INCIDENTS.length);
  assert.deepEqual(findLeaks(all.stdout, "alpha"), []);
  const { why } = INCIDENTS.find(({ id }) => id === "emergency-stop")!;
  assert.equal(question.code, 0);
  assert.ok(!question.stdout.includes(why), "a question does not give its answer away");
  assert.ok(!question.stdout.includes("[x]"));
  assert.deepEqual([right.code, wrong.code, unknown.code], [0, 1, 2]);
  assert.match(wrong.stdout, /^Not that/u);
});
