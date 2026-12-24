import { closeSync, fsyncSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { digestOf } from "./digest.ts";
import { checkApproval, type ApprovalKey, type NonceStore } from "./approvals.ts";
import { closed, int, oneOf } from "./shape.ts";

export interface SwitchState {
  schema: "generatedart.killswitch/v1";
  state: "running" | "halted";
  epoch: number;
}
const shape = closed({
  schema: oneOf("generatedart.killswitch/v1"),
  state: oneOf("running", "halted"),
  epoch: int(),
});

/** File-backed stop. Missing, unreadable or malformed state reads as halted. */
export class KillSwitch {
  readonly #file: string;
  constructor(file: string) {
    this.#file = file;
  }

  read(): SwitchState | null {
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.#file, "utf8"));
      return shape(parsed, "switch") ? null : (parsed as SwitchState);
    } catch {
      return null;
    }
  }

  get halted(): boolean {
    return this.read()?.state !== "running";
  }

  #write(state: SwitchState): void {
    const tmp = `${this.#file}.${process.pid}.tmp`;
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeSync(fd, JSON.stringify(state));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, this.#file);
  }

  /** Any principal may stop the system. */
  halt(): void {
    this.#write({
      schema: "generatedart.killswitch/v1",
      state: "halted",
      epoch: (this.read()?.epoch ?? 0) + 1,
    });
  }

  /** The digest a human must sign to restart. It names this exact halt. */
  releaseSubject(): string {
    return digestOf({ action: "release-killswitch", epoch: this.read()?.epoch ?? 0 });
  }

  release(
    approval: unknown,
    opts: {
      project: string;
      policyDigest: string;
      haltedBy: string;
      now: number;
      keys: readonly ApprovalKey[];
      revoked: ReadonlySet<string>;
      nonces: NonceStore;
    },
  ): string | null {
    const failure = checkApproval(
      approval,
      {
        project: opts.project,
        tool: "runtime.release",
        subjectDigest: this.releaseSubject(),
        policyDigest: opts.policyDigest,
        author: opts.haltedBy,
        now: opts.now,
      },
      opts.keys,
      opts.revoked,
      opts.nonces,
    );
    if (failure) return failure;
    this.#write({
      schema: "generatedart.killswitch/v1",
      state: "running",
      epoch: (this.read()?.epoch ?? 0) + 1,
    });
    return null;
  }
}
