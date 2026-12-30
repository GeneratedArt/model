import type { VisualProgram } from "./program.ts";

export interface Mark {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly radius: number;
  readonly ink: number;
  readonly alpha: number;
}
export interface Pointer {
  readonly x: number;
  readonly y: number;
}

export function evaluate(
  program: VisualProgram,
  frame: number,
  pointer?: Pointer,
): ReadonlyMap<string, readonly Mark[]>;
export function stream(seed: number, name: string): () => number;
