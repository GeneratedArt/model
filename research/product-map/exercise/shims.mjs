/* global Request, structuredClone */
// In-memory stand-ins for Cloudflare bindings. D1 is backed by node:sqlite so the product's own
// SQL and migration run unmodified. No network, no credentials.
import { DatabaseSync } from "node:sqlite";

export function d1(migrationSql) {
  const db = new DatabaseSync(":memory:");
  db.exec(migrationSql);
  const prepare = (sql) => {
    const make = (args) => ({
      bind: (...a) => make(a),
      run: async () => ({ success: true, meta: db.prepare(sql).run(...args) }),
      first: async () => db.prepare(sql).get(...args) ?? null,
      all: async () => ({ results: db.prepare(sql).all(...args) }),
    });
    return make([]);
  };
  return { prepare, batch: (stmts) => Promise.all(stmts.map((s) => s.run())), raw: db };
}

export function kv() {
  const m = new Map();
  return {
    get: async (k) => m.get(k) ?? null,
    put: async (k, v) => void m.set(k, v),
    delete: async (k) => void m.delete(k),
    map: m,
  };
}

export function queue() {
  const sent = [];
  return { send: async (m) => void sent.push(structuredClone(m)), sent };
}

/** Replace global fetch for the duration of fn. Every unexpected host fails loudly. */
export async function withFetch(handler, fn) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init) => {
    const req = new Request(input, init);
    calls.push({ method: req.method, url: req.url });
    return handler(req, calls);
  };
  try {
    return { result: await fn(), calls };
  } finally {
    globalThis.fetch = original;
  }
}
