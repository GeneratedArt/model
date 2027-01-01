import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DriveError,
  DriveIndex,
  GoogleDriveProvider,
  sync,
  type DriveFile,
  type RightsPort,
} from "@generatedart/ingest-drive";

/** Synthetic responses in the documented shape. No request leaves the process. */
type Reply = { status?: number; body: unknown };
const folder = "application/vnd.google-apps.folder";
const meta = (id: string, mimeType: string, parents: string[], version = "7") => ({
  id,
  name: `title ${id}`,
  mimeType,
  parents,
  modifiedTime: "2026-01-02T03:04:05Z",
  version,
});

function provider(answer: (url: URL) => Reply, scope?: { rootId: string; sharedDriveId?: string }) {
  const seen: { url: URL; init: RequestInit | undefined }[] = [];
  const fake = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    seen.push({ url, init });
    const { status = 200, body } = answer(url);
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  };
  const drive = new GoogleDriveProvider({
    fetch: fake,
    token: () => Promise.resolve("t"),
    ...(scope === undefined ? {} : { scope }),
  });
  return { drive, seen };
}

const doc: DriveFile = {
  fileId: "doc1",
  title: "",
  kind: "document",
  parentId: "root",
  modifiedAt: "",
  revision: "7",
  trashed: false,
  shortcutTarget: null,
};
const code = (expected: string) => (e: unknown) => e instanceof DriveError && e.code === expected;

function workspace(url: URL): Reply {
  const p = url.pathname;
  const native = "application/vnd.google-apps";
  if (p.endsWith("/startPageToken")) return { body: { startPageToken: "10" } };
  if (p.endsWith("/changes")) return { body: { changes: [], newStartPageToken: "11" } };
  if (p.endsWith("/files")) {
    return {
      body: {
        files: [
          meta("doc1", `${native}.document`, ["root"]),
          meta("sheet1", `${native}.spreadsheet`, ["root"]),
          meta("pdf1", "application/pdf", ["root"]),
          meta("both", `${native}.document`, ["root", "elsewhere"]),
        ],
      },
    };
  }
  if (p.endsWith("/files/root")) return { body: meta("root", folder, []) };
  if (p.endsWith("/files/pdf1")) return { body: meta("pdf1", "application/pdf", ["root"]) };
  if (p.endsWith("/files/doc1")) {
    return { body: meta("doc1", `${native}.document`, ["root"]) };
  }
  if (p.endsWith("/files/sheet1")) {
    return { body: meta("sheet1", `${native}.spreadsheet`, ["root"]) };
  }
  if (p.endsWith("/documents/doc1")) {
    const paragraph = (content: string, namedStyleType = "NORMAL_TEXT") => ({
      paragraph: { elements: [{ textRun: { content } }], paragraphStyle: { namedStyleType } },
    });
    const cell = (content: string) => ({ content: [paragraph(content)] });
    return {
      body: {
        tabs: [
          {
            tabProperties: { title: "Main" },
            documentTab: {
              body: {
                content: [
                  { sectionBreak: {} },
                  paragraph("Heading\n", "HEADING_1"),
                  paragraph("Truchet tiles.\n"),
                  { table: { tableRows: [{ tableCells: [cell("a\n"), cell("b\n")] }] } },
                ],
              },
            },
            childTabs: [
              {
                tabProperties: { title: "Child" },
                documentTab: { body: { content: [paragraph("Moire.\n")] } },
              },
            ],
          },
        ],
      },
    };
  }
  if (p.endsWith("/values:batchGet")) {
    return { body: { valueRanges: [{ values: [[], ["Koch", 4]] }] } };
  }
  if (p.endsWith("/spreadsheets/sheet1")) {
    return { body: { sheets: [{ properties: { title: "It's", sheetType: "GRID" } }] } };
  }
  return { status: 404, body: {} };
}

describe("GoogleDriveProvider", () => {
  it("rechecks nested ancestry after extraction and refuses a moved document", async () => {
    let nestedParent = "root";
    let contentReads = 0;
    const { drive } = provider(
      (url) => {
        if (url.pathname.endsWith("/files/doc1"))
          return { body: meta("doc1", "application/vnd.google-apps.document", ["nested"]) };
        if (url.pathname.endsWith("/files/nested"))
          return { body: meta("nested", folder, [nestedParent]) };
        if (url.pathname.endsWith("/documents/doc1")) {
          contentReads++;
          nestedParent = "outside";
        }
        return workspace(url);
      },
      { rootId: "root" },
    );
    await assert.rejects(drive.export({ ...doc, parentId: "nested" }), code("not_found"));
    await assert.rejects(drive.export({ ...doc, parentId: "nested" }), code("not_found"));
    assert.equal(contentReads, 1);
  });

  it("uses the supplied shared drive for folder and change listing", async () => {
    const { drive, seen } = provider(workspace, { rootId: "root", sharedDriveId: "library" });
    await drive.listChildren("root", null);
    await drive.startCursor();
    await drive.listChanges("10");
    const scoped = seen.filter(({ url }) => !url.pathname.endsWith("/files/root"));
    assert.equal(scoped.length, 3);
    assert.ok(
      scoped.every(
        ({ url, init }) => url.searchParams.get("driveId") === "library" && init?.method === "GET",
      ),
    );
    assert.equal(scoped[0]?.url.searchParams.get("corpora"), "drive");
  });

  it("interrupts a repeated page token instead of completing a walk", async () => {
    const { drive } = provider((url) =>
      url.pathname.endsWith("/files")
        ? { body: { files: [], nextPageToken: "repeat" } }
        : workspace(url),
    );
    const at = "2026-03-01T00:00:00.000Z";
    const index = new DriveIndex(":memory:", () => new Date(at));
    try {
      const receipt = await sync(index, drive, {
        rootId: "root",
        rights: {
          decide: () => ({ outcome: "denied", policyVersion: "fixture", validUntil: null }),
        },
        now: () => at,
      });
      assert.equal(receipt.outcome, "interrupted");
      assert.equal(receipt.reason, "folder_pagination_unconfirmed");
      assert.equal(receipt.pendingPages, 1);
    } finally {
      index.close();
    }
  });
  it("syncs a synthetic workspace with GET requests to known hosts only", async () => {
    const { drive, seen } = provider(workspace);
    const rights: RightsPort = {
      decide: () => ({ outcome: "eligible", policyVersion: "test/1", validUntil: null }),
    };
    const at = "2026-03-01T00:00:00.000Z";
    const index = new DriveIndex(":memory:", () => new Date(at));
    const r = await sync(index, drive, { rootId: "root", rights, now: () => at });
    assert.equal(r.outcome, "partial");
    assert.equal(r.evidenceClass, "synthetic");
    assert.equal(r.counts.unreadable, 1);
    assert.equal(r.counts.fetched, 2);
    // A file with two parents is not provably inside the tree.
    assert.equal(index.file("both"), null);
    const hit = (q: string) => index.search(q, { rights, purpose: "index", at })[0];
    assert.equal(hit("truchet")?.tab, "Main");
    assert.equal(hit("moire")?.tab, "Child");
    assert.equal(hit("koch")?.range, "A2:B2");
    for (const { url, init } of seen) {
      assert.equal(init?.method, "GET");
      assert.equal(init.redirect, "error");
      assert.match(url.hostname, /^(www|docs|sheets)\.googleapis\.com$/);
      assert.ok(!url.href.includes("access_token"));
    }
    const batch = seen.find((s) => s.url.pathname.endsWith("batchGet"));
    assert.equal(batch?.url.searchParams.get("ranges"), "'It''s'");
  });

  it("maps failures to distinct results", async () => {
    const cases: [number, unknown, string][] = [
      [401, {}, "access_denied"],
      [403, {}, "access_denied"],
      [403, { error: { errors: [{ reason: "userRateLimitExceeded" }] } }, "rate_limited"],
      [404, {}, "not_found"],
      [410, {}, "cursor_expired"],
      [429, {}, "rate_limited"],
      [503, {}, "unavailable"],
      [400, {}, "unexpected_response"],
      [200, {}, "unexpected_response"],
    ];
    for (const [status, body, expected] of cases) {
      const { drive } = provider(() => ({ status, body }));
      await assert.rejects(drive.listChildren("root", null), code(expected));
    }
  });

  it("rejects a partial listing, a strange ID and an edit during export", async () => {
    const partial = provider(() => ({ body: { files: [], incompleteSearch: true } }));
    await assert.rejects(partial.drive.listChildren("root", null), code("unavailable"));

    const { drive, seen } = provider(() => ({ body: {} }));
    await assert.rejects(drive.getFile("x' or 'a' in parents"), code("unexpected_response"));
    assert.equal(seen.length, 0);

    let version = 7;
    const moving = provider((url) => {
      const reply = workspace(url);
      if (!url.pathname.endsWith("/files/doc1")) return reply;
      version += 1;
      return { body: { ...(reply.body as object), version: String(version) } };
    });
    await assert.rejects(moving.drive.export(doc), code("unavailable"));
  });

  it("does not read a broken answer as an empty spreadsheet", async () => {
    const sheet: DriveFile = { ...doc, fileId: "sheet1", kind: "spreadsheet" };
    for (const body of [null, [], "cut off", {}]) {
      const { drive } = provider((url) =>
        url.pathname.endsWith("/spreadsheets/sheet1") ? { body } : workspace(url),
      );
      await assert.rejects(drive.export(sheet), code("unexpected_response"));
    }
  });

  it("keeps the token and response out of errors", async () => {
    const drive = new GoogleDriveProvider({
      fetch: () => Promise.reject(new Error("secret-token at https://host/private-id")),
      token: () => Promise.resolve("secret-token"),
    });
    await assert.rejects(
      drive.getFile("private-id"),
      (e: Error) => e.message === "drive provider: unavailable",
    );
  });
});

it("binds a range result to the permitted revision and pads only trailing blank rows", async () => {
  const sheet: DriveFile = { ...doc, fileId: "sheet1", kind: "spreadsheet" };
  const { drive, seen } = provider((url) =>
    url.pathname.endsWith("/values:batchGet")
      ? { body: { valueRanges: [{ range: "'Catalogue'!B6:B8", values: [["first"], []] }] } }
      : workspace(url),
  );
  const result = await drive.readInventoryColumn(sheet, "Catalogue", "B6:B8", async () => true);
  assert.deepEqual(result, { fileId: "sheet1", revision: "7", cells: ["first", null, null] });
  assert.equal(
    seen.find(({ url }) => url.pathname.endsWith("batchGet"))?.url.searchParams.get("ranges"),
    "'Catalogue'!B6:B8",
  );
  let grant = 0;
  await assert.rejects(
    drive.readInventoryColumn(sheet, "Catalogue", "B6:B8", async () => ++grant < 2),
    code("access_denied"),
  );
  const count = seen.length;
  await assert.rejects(
    drive.readInventoryColumn(sheet, "Catalogue", "B6:C8", async () => true),
    code("unexpected_response"),
  );
  assert.equal(seen.length, count);
});

it("rejects stale metadata before asking for source bytes", async () => {
  const { drive, seen } = provider(workspace);
  await assert.rejects(drive.export({ ...doc, revision: "6" }), code("unavailable"));
  assert.equal(seen.length, 1);
});

it("admits verified PDF text only through the injected extractor", async () => {
  const evidence = Buffer.from("%PDF-synthetic-fixture");
  const pdf: DriveFile = { ...doc, fileId: "pdf1", kind: "pdf" };
  let fetched = 0;
  let decoded = 0;
  const fetchPdf = (input: string | URL | Request): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.searchParams.has("alt")) {
      fetched++;
      return Promise.resolve(
        new Response(evidence, { headers: { "content-type": "application/pdf" } }),
      );
    }
    const { body, status = 200 } = workspace(url);
    return Promise.resolve(new Response(JSON.stringify(body), { status }));
  };
  const token = () => Promise.resolve("fixture-token");
  await assert.rejects(
    new GoogleDriveProvider({ token, fetch: fetchPdf }).export(pdf),
    code("unavailable"),
  );
  assert.equal(fetched, 0);
  const drive = new GoogleDriveProvider({
    token,
    fetch: fetchPdf,
    pdf: {
      async extract(bytes) {
        decoded++;
        assert.deepEqual(Buffer.from(bytes), evidence);
        return ["Visible abstract pattern", "Revision-pinned second page"];
      },
    },
  });
  assert.deepEqual(await drive.export(pdf), {
    revision: "7",
    sections: [
      { kind: "text", tab: "page 1", text: "Visible abstract pattern" },
      { kind: "text", tab: "page 2", text: "Revision-pinned second page" },
    ],
  });
  assert.equal(decoded, 1);
});
