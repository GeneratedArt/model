import { createPublicKey, type KeyObject, verify } from "node:crypto";
import { structuredDigest } from "@generatedart/contracts";
import { object, type Parser, text } from "./shape.ts";

/** What a key may sign. An approval key cannot issue grants, and the other way round. */
export type Purpose = "resource-map" | "project-grant" | "approval-operator" | "approval-owner";

export interface TrustedKey {
  readonly keyId: string;
  /** The person or service behind the key. */
  readonly principalId: string;
  readonly purposes: readonly Purpose[];
  /** Ed25519, as PEM. */
  readonly publicKey: string;
}

/** Code that signs is not part of this package, so nothing in it can grant or approve. */
export interface Envelope {
  readonly payload: unknown;
  readonly keyId: string;
  readonly signature: string;
}

const envelope = object({
  payload: (value: unknown) => value,
  keyId: text(/^[a-z0-9][a-z0-9-]{0,62}$/),
  signature: text(/^[A-Za-z0-9+/]{86}==$/),
});

export class UntrustedError extends Error {
  override readonly name = "UntrustedError";
}

/** The bytes a signature covers. The kind is part of them, so one kind cannot pass for another. */
export function signedBytes(kind: string, payload: unknown): Uint8Array {
  return Buffer.from(structuredDigest(`cloudflare-${kind}/1`, payload));
}

export class KeyRing {
  readonly #keys: ReadonlyMap<string, TrustedKey & { readonly key: KeyObject }>;

  constructor(keys: readonly TrustedKey[]) {
    this.#keys = new Map(
      keys.map((k) => {
        const key = createPublicKey(k.publicKey);
        if (key.asymmetricKeyType !== "ed25519") throw new UntrustedError("key is not Ed25519");
        return [k.keyId, { ...k, purposes: [...k.purposes], key }];
      }),
    );
    if (this.#keys.size !== keys.length) throw new UntrustedError("key ID is used twice");
  }

  /** Returns the parsed payload and who signed it for which purpose, or throws. */
  open<T>(
    kind: string,
    purposes: readonly Purpose[],
    parse: Parser<T>,
    input: unknown,
  ): { payload: T; signer: string; purposes: readonly Purpose[]; digest: string } {
    const { payload, keyId, signature } = envelope(input);
    const known = this.#keys.get(keyId);
    const allowed = purposes.filter((p) => known?.purposes.includes(p) === true);
    if (known === undefined || allowed.length === 0) {
      throw new UntrustedError("signer is not trusted for this");
    }
    // Parsed first, so that the signature is checked on the copy that is used.
    const parsed = parse(payload, "/payload");
    if (!verify(null, signedBytes(kind, parsed), known.key, Buffer.from(signature, "base64"))) {
      throw new UntrustedError("signature does not match");
    }
    return {
      payload: parsed,
      signer: known.principalId,
      purposes: allowed,
      digest: structuredDigest(`cloudflare-${kind}/1`, parsed),
    };
  }
}
