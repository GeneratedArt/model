import assert from "node:assert/strict";
import { test } from "node:test";
import { checkPages, type PagesFacts } from "../src/index.ts";

const good: PagesFacts = {
  cwd: "site",
  root: "site",
  upload: "site/_site",
  basePath: "",
  requiredBasePath: "",
  publishers: 1,
  files: {
    Gemfile: 'source "https://rubygems.org"',
    "Gemfile.lock": "BUNDLED WITH",
    "site/Gemfile": 'gem "jekyll", "~> 3.8.7"',
    "site/Gemfile.lock": "BUNDLED WITH",
    "site/_config.yml": "title: Fixture",
  },
  built: ["index.html", "assets/site.css"],
  historicalLog: "unavailable",
};

test("a consistent Pages build inventory preserves the missing historical evidence", () => {
  assert.deepEqual(checkPages(good), {
    build: "fixture_consistent",
    reasons: ["historical_log_unavailable"],
  });
});

test("root Jekyll invocation cannot prove the nested site was built", () => {
  assert.deepEqual(
    checkPages({ ...good, cwd: ".", root: ".", upload: "_site", built: null, publishers: 2 })
      .reasons,
    [
      "jekyll_undeclared",
      "missing_site_config",
      "publisher_unresolved",
      "build_unobserved",
      "historical_log_unavailable",
    ],
  );
  for (const [changes, reason] of [
    [{ files: {} }, "missing_gemfile"],
    [{ upload: "../out" }, "unsafe_path"],
    [{ upload: "_site" }, "output_path_mismatch"],
    [{ built: ["../index.html"] }, "unsafe_artifact_member"],
    [{ built: ["assets/only.css"] }, "missing_output"],
    [{ basePath: "/wrong" }, "base_path_mismatch"],
  ] as const) {
    const report = checkPages({ ...good, ...changes });
    assert.equal(report.build, "not_proven");
    assert.ok(report.reasons.includes(reason), reason);
  }
});
