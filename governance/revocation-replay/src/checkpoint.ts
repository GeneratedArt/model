import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isPlainObject } from "../../../packages/contracts/src/index.ts";
import { openDataDir, writeAtomic } from "../../../packages/evidence-store/src/index.ts";
import { instant, sameHead, type Event, type Head, type Journal } from "./journal.ts";

const digest = /^sha256:[0-9a-f]{64}$/u;

/** Caller places the witness on storage that is excluded from disposable-index restore. One writer. */
export class Checkpoint {
  readonly #file: string;

  constructor(directory: string) {
    this.#file = join(openDataDir(directory), "revocation-head.json");
  }

  initialize(head: Head): void {
    if (head.epoch !== 0 || existsSync(this.#file))
      throw new Error("checkpoint_initialization_refused");
    writeAtomic(this.#file, JSON.stringify(head));
  }

  read(): Head | null {
    if (!existsSync(this.#file)) return null;
    const value: unknown = JSON.parse(readFileSync(this.#file, "utf8"));
    if (
      !isPlainObject(value) ||
      Object.keys(value).sort().join() !== "digest,effectiveAt,epoch,project" ||
      typeof value["project"] !== "string" ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u.test(value["project"]) ||
      typeof value["epoch"] !== "number" ||
      !Number.isSafeInteger(value["epoch"]) ||
      value["epoch"] < 0 ||
      typeof value["digest"] !== "string" ||
      !digest.test(value["digest"]) ||
      !instant(value["effectiveAt"])
    )
      throw new Error("invalid_revocation_checkpoint");
    return {
      project: value["project"],
      epoch: value["epoch"],
      digest: value["digest"],
      effectiveAt: value["effectiveAt"],
    };
  }

  advance(previous: Head, next: Head): void {
    const current = this.read();
    if (
      current === null ||
      !sameHead(previous, current) ||
      previous.project !== next.project ||
      next.epoch !== previous.epoch + 1 ||
      next.effectiveAt < previous.effectiveAt
    )
      throw new Error("revocation_checkpoint_conflict");
    writeAtomic(this.#file, JSON.stringify(next));
  }
}

/** A retry can complete a witnessed append interrupted between the journal and checkpoint writes. */
export function appendWitnessed(journal: Journal, checkpoint: Checkpoint, event: Event): Head {
  const prior = checkpoint.read();
  if (prior === null) throw new Error("revocation_checkpoint_unavailable");
  const history = journal.inspect();
  const witnessed = history.checkpoints[prior.epoch];
  if (
    witnessed === undefined ||
    !sameHead(witnessed, prior) ||
    history.head.epoch > prior.epoch + 1 ||
    event.epoch > prior.epoch + 1 ||
    (history.head.epoch > prior.epoch && history.head.epoch !== event.epoch)
  ) {
    throw new Error("revocation_checkpoint_conflict");
  }
  const next = journal.append(event);
  if (!sameHead(prior, next)) checkpoint.advance(prior, next);
  return next;
}
