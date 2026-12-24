import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { canonicalize } from "@generatedart/contracts";
import type { Context } from "./context.ts";
import { ConnectorError } from "./errors.ts";

/** What a cursor belongs to. It opens only with exactly the same values. */
export interface CursorBinding {
  readonly context: Context;
  readonly operationId: string;
  /** Everything else that shapes the list: target, filter, page size. Plain JSON. */
  readonly query: unknown;
  /** Revision of the grant or snapshot. A cursor does not outlive a revocation. */
  readonly revision: string;
}

const invalid = () => new ConnectorError("cursor_invalid", "cursor does not fit this request");

/**
 * Makes and opens the cursors that callers see. The provider's page token inside is encrypted,
 * because it can hold provider IDs, and bound to project, principal, environment and query.
 * Keys live as long as the process, so a restart ends every list.
 */
export class CursorSealer {
  readonly #key: Uint8Array;
  readonly #lifetimeMs: number;

  constructor(options: { key?: Uint8Array; lifetimeMs?: number } = {}) {
    this.#key = options.key ?? randomBytes(32);
    this.#lifetimeMs = options.lifetimeMs ?? 900_000;
    if (this.#key.byteLength !== 32) throw new RangeError("the cursor key needs 32 bytes");
  }

  #bound({ context, operationId, query, revision }: CursorBinding): Buffer {
    const { projectKey, principalId, environment } = context;
    return Buffer.from(
      canonicalize({
        ...{ use: "generatedart:cloudflare-cursor/v1", projectKey, principalId, environment },
        ...{ operationId, query, revision },
      }),
    );
  }

  seal(binding: CursorBinding, state: string, now: number): string {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#key, nonce);
    cipher.setAAD(this.#bound(binding));
    const text = JSON.stringify([now + this.#lifetimeMs, state]);
    const sealed = Buffer.concat([cipher.update(text, "utf8"), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), sealed]).toString("base64url");
  }

  open(binding: CursorBinding, cursor: string, now: number): string {
    if (cursor.length > 8192 || !/^[A-Za-z0-9_-]{40,}$/.test(cursor)) throw invalid();
    const bytes = Buffer.from(cursor, "base64url");
    // Several spellings decode to the same bytes. Only one was issued.
    if (bytes.toString("base64url") !== cursor) throw invalid();
    let opened: [number, string];
    try {
      const cipher = createDecipheriv("aes-256-gcm", this.#key, bytes.subarray(0, 12), {
        authTagLength: 16,
      });
      cipher.setAAD(this.#bound(binding));
      cipher.setAuthTag(bytes.subarray(12, 28));
      const text = Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]);
      opened = JSON.parse(text.toString("utf8")) as [number, string];
    } catch {
      throw invalid();
    }
    if (opened[0] <= now) throw new ConnectorError("cursor_invalid", "cursor has expired");
    return opened[1];
  }
}
