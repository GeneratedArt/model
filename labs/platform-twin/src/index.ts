import { DatabaseSync } from "node:sqlite";

export const CONTRACT = "generatedart.platform-fixture/v1";
export const SOURCE_CONTEXT = {
  website: {
    repository: "GeneratedArt/website",
    revision: "363e142fb9f636478761e80d94e6dfe752e98159",
  },
  platform: {
    repository: "GeneratedArt/platform",
    revision: "fc8063130a9e8dbf38b1486036fbd0244a997c80",
  },
} as const;
export type Consumer = "artist-a" | "artist-b";
export interface Features {
  preview: boolean;
  retry: boolean;
  schemaPreview?: boolean;
  queueRetry?: boolean;
}
interface Piece {
  id: string;
  owner: Consumer;
  release: number;
}
interface Delivery {
  id: string;
  piece: string;
  release: number;
  owner: Consumer;
  epoch: number;
  due: number;
  attempts: number;
}
interface Snapshot {
  pieces: Piece[];
  objects: [string, string][];
  masters: { piece: string; release: number }[];
}
const change = "ALTER TABLE pieces ADD COLUMN preview TEXT";
const reverse = "ALTER TABLE pieces DROP COLUMN preview";
const validId = (id: string) => /^[a-z][a-z0-9-]{0,30}$/.test(id);
const artKey = (piece: string, release: number) => `${piece}/${release}`;

/** Fresh SQLite, private fixture objects, no network listener, no real bindings. */
export function createPlatformTwin(settings: Features) {
  const features = { ...settings };
  let schemaPreview = features.schemaPreview ?? features.preview;
  const db = new DatabaseSync(":memory:");
  db.exec(`
    PRAGMA foreign_keys = ON;
    CREATE TABLE consent (owner TEXT PRIMARY KEY, epoch INTEGER NOT NULL, active INTEGER NOT NULL);
    INSERT INTO consent VALUES ('artist-a', 1, 1), ('artist-b', 1, 1);
    CREATE TABLE pieces (id TEXT PRIMARY KEY, owner TEXT NOT NULL, release INTEGER NOT NULL);
    CREATE TABLE tombstones (id TEXT PRIMARY KEY);
    CREATE TABLE delivered (id TEXT PRIMARY KEY);
    CREATE TABLE masters (
      piece TEXT PRIMARY KEY REFERENCES pieces(id) ON DELETE CASCADE, release INTEGER NOT NULL
    );
  `);
  if (schemaPreview) db.exec(change);
  const objects = new Map<string, string>();
  let queue: Delivery[] = [];
  let tick = 0;
  let deliveryNumber = 0;
  const trace: { tick: number; event: string }[] = [];
  const record = (event: string) => trace.push({ tick, event });
  const piece = (id: string) =>
    db.prepare("SELECT id, owner, release FROM pieces WHERE id = ?").get(id) as Piece | undefined;
  const consent = (owner: Consumer) => {
    const row = db.prepare("SELECT active, epoch FROM consent WHERE owner = ?").get(owner);
    return row?.["active"] === 1 ? Number(row["epoch"]) : null;
  };
  const dropObjects = (id: string) => {
    for (const key of objects.keys()) if (key.startsWith(id + "/")) objects.delete(key);
  };
  const discard = (id: string) => {
    db.prepare("INSERT OR IGNORE INTO tombstones VALUES (?)").run(id);
    db.prepare("DELETE FROM pieces WHERE id = ?").run(id);
    dropObjects(id);
  };
  const owned = (owner: Consumer, id: string) => {
    const row = piece(id);
    return consent(owner) !== null && row?.owner === owner ? row : undefined;
  };
  const request = async (owner: Consumer, input: Request): Promise<Response> => {
    const route = new URL(input.url);
    const match = /^\/fixture\/pieces\/([a-z][a-z0-9-]{0,30})(\/master)?$/.exec(route.pathname);
    if (route.origin !== "https://fixture.invalid" || route.search || !match?.[1])
      return Response.json({ error: "unknown-route" }, { status: 404 });
    const id = match[1];
    const current = owned(owner, id);
    if (input.method === "GET" && current) {
      if (match[2]) {
        const master = db.prepare("SELECT release FROM masters WHERE piece = ?").get(id);
        const object = objects.get(artKey(id, current.release));
        if (master?.["release"] === current.release && object !== undefined)
          return Response.json({ id, release: current.release, object });
      } else {
        const preview =
          features.preview && schemaPreview
            ? db.prepare("SELECT preview FROM pieces WHERE id = ?").get(id)?.["preview"]
            : undefined;
        return Response.json({
          id,
          release: current.release,
          ...(typeof preview === "string" && { preview }),
        });
      }
    }
    if (input.method === "PUT" && !match[2] && consent(owner) !== null && !piece(id)) {
      if (
        db.prepare("SELECT id FROM tombstones WHERE id = ?").get(id) ||
        Number(db.prepare("SELECT count(*) AS n FROM pieces").get()?.["n"]) >= 24
      )
        return Response.json({ error: "unavailable" }, { status: 409 });

      // The local client sends a single bounded body. Inspect the stream before accumulating it.
      let preview: string | null = null;
      const reader = input.body?.getReader();
      if (reader) {
        try {
          const decoder = new TextDecoder("utf-8", { fatal: true });
          let bytes = 0;
          let body = "";
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            const data: unknown = chunk.value;
            if (!(data instanceof Uint8Array)) throw new Error("body");
            bytes += data.byteLength;
            if (bytes > 256) {
              await reader.cancel();
              return Response.json({ error: "too-large" }, { status: 413 });
            }
            body += decoder.decode(data, { stream: true });
          }
          const value: unknown = JSON.parse(body + decoder.decode());
          if (
            !value ||
            typeof value !== "object" ||
            Object.getPrototypeOf(value) !== Object.prototype
          )
            throw new Error("body");
          const entries = Object.entries(value);
          if (
            entries.length > 1 ||
            entries.some(
              ([key, text]) =>
                !features.preview ||
                key !== "preview" ||
                typeof text !== "string" ||
                !/^[a-z0-9 -]{1,48}$/.test(text),
            )
          )
            throw new Error("body");
          preview = typeof entries[0]?.[1] === "string" ? entries[0][1] : null;
        } catch {
          return Response.json({ error: "invalid-body" }, { status: 400 });
        } finally {
          reader.releaseLock();
        }
      }
      // Reading a stream yielded control. Confirm consent and capacity before writing.
      if (
        consent(owner) === null ||
        piece(id) ||
        db.prepare("SELECT id FROM tombstones WHERE id = ?").get(id) ||
        Number(db.prepare("SELECT count(*) AS n FROM pieces").get()?.["n"]) >= 24
      )
        return Response.json({ error: "unavailable" }, { status: 409 });
      if (preview !== null && !schemaPreview)
        return Response.json({ error: "preview-schema-unavailable" }, { status: 409 });
      if (schemaPreview)
        db.prepare("INSERT INTO pieces (id, owner, release, preview) VALUES (?, ?, 1, ?)").run(
          id,
          owner,
          preview,
        );
      else db.prepare("INSERT INTO pieces (id, owner, release) VALUES (?, ?, 1)").run(id, owner);
      record("piece-created");
      return Response.json({ id, release: 1 }, { status: 201 });
    }
    return Response.json({ error: "unavailable" }, { status: 404 });
  };
  const enqueue = (owner: Consumer, id: string) => {
    const row = owned(owner, id);
    const epoch = consent(owner);
    if (!row || epoch === null || queue.length >= 32 || deliveryNumber >= 64) return null;
    const message = {
      id: `delivery-${++deliveryNumber}`,
      piece: id,
      release: row.release,
      owner,
      epoch,
      due: tick,
      attempts: 0,
    };
    queue.push(message);
    record("queued");
    return message.id;
  };
  const retryDuplicate = (id: string) => {
    const message = queue.find((item) => item.id === id);
    if (!message || queue.length >= 32) return false;
    queue.push({ ...message });
    return true;
  };
  const deliver = (id: string, transientFailure = false) => {
    const index = queue.findIndex((entry) => entry.id === id && entry.due <= tick);
    const message = queue[index];
    if (!message) return "not-due";
    queue.splice(index, 1);
    if (db.prepare("SELECT id FROM delivered WHERE id = ?").get(id)) {
      record("duplicate");
      return "duplicate";
    }
    const row = owned(message.owner, message.piece);
    if (row?.release !== message.release || consent(message.owner) !== message.epoch) {
      record("stale");
      return "stale";
    }
    if (transientFailure) {
      queue = queue.filter((candidate) => candidate.id !== id);
      if (features.retry && features.queueRetry !== false && message.attempts < 2) {
        queue.push({ ...message, attempts: message.attempts + 1, due: tick + 2 });
        record("retry");
        return "retry";
      }
      record("failed");
      return "failed";
    }
    const key = artKey(row.id, row.release);
    if (objects.size >= 24 && !objects.has(key)) return "capacity";
    db.exec("BEGIN");
    try {
      db.prepare("INSERT INTO delivered VALUES (?)").run(id);
      db.prepare("INSERT OR REPLACE INTO masters VALUES (?, ?)").run(row.id, row.release);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
    objects.set(key, `synthetic-master-${row.release}`);
    record("completed");
    return "completed";
  };
  const inspect = (): Snapshot => ({
    pieces: db
      .prepare("SELECT id, owner, release FROM pieces ORDER BY id")
      .all() as unknown as Piece[],
    objects: [...objects.entries()].sort(([a], [b]) => a.localeCompare(b, "en")),
    masters: db
      .prepare("SELECT piece, release FROM masters ORDER BY piece")
      .all() as unknown as Snapshot["masters"],
  });
  const snapshots = new WeakMap<object, Snapshot>();

  return {
    request,
    enqueue,
    retryDuplicate,
    deliver,
    inspect,
    audit: () => structuredClone(trace),
    advance(ticks: number) {
      if (!Number.isSafeInteger(ticks) || ticks < 1 || ticks > 60 || tick + ticks > 1000)
        throw new RangeError("fixture clock");
      tick += ticks;
    },
    revise(owner: Consumer, id: string) {
      if (!owned(owner, id)) return false;
      db.prepare("UPDATE pieces SET release = release + 1 WHERE id = ?").run(id);
      db.prepare("DELETE FROM masters WHERE piece = ?").run(id);
      dropObjects(id);
      return true;
    },
    revoke(owner: Consumer) {
      db.prepare("UPDATE consent SET active = 0, epoch = epoch + 1 WHERE owner = ?").run(owner);
      for (const row of inspect().pieces) if (row.owner === owner) discard(row.id);
      record("revoked");
    },
    snapshot() {
      const token = {};
      snapshots.set(token, inspect());
      return token;
    },
    restore(token: object) {
      const old = snapshots.get(token);
      if (!old) return false;
      for (const row of old.pieces) {
        if (
          !validId(row.id) ||
          consent(row.owner) === null ||
          db.prepare("SELECT id FROM tombstones WHERE id = ?").get(row.id)
        )
          continue;
        // An older snapshot never replaces a newer release or adds a stale master.
        const current = piece(row.id);
        if (!current)
          db.prepare("INSERT INTO pieces (id, owner, release) VALUES (?, ?, ?)").run(
            row.id,
            row.owner,
            row.release,
          );
        if (current && (current.release !== row.release || current.owner !== row.owner)) continue;
        const master = old.masters.some(
          (entry) => entry.piece === row.id && entry.release === row.release,
        );
        const object = old.objects.find(([key]) => key === artKey(row.id, row.release));
        if (master && object && objects.size < 24) {
          db.prepare("INSERT OR IGNORE INTO masters VALUES (?, ?)").run(row.id, row.release);
          objects.set(...object);
        }
      }
      record("restored");
      return true;
    },
    rollbackPreview() {
      if (schemaPreview) {
        db.exec(reverse);
        schemaPreview = false;
      }
      features.preview = false;
    },
    close: () => {
      db.close();
    },
  };
}

export function clientRequest(id: string, method: "PUT" | "GET", preview?: string, master = false) {
  if (!validId(id)) throw new TypeError("fixture identifier");
  return new Request("https://fixture.invalid/fixture/pieces/" + id + (master ? "/master" : ""), {
    method,
    ...(preview === undefined ? {} : { body: JSON.stringify({ preview }) }),
  });
}
