export * from "./parse.ts";
export * from "./plan.ts";
export * from "./propose.ts";
export * from "./review.ts";

/** Names a review as the reason of a `ChangeIntent`. The plan's digest then depends on it. */
export const reviewRef = ({ digest }: { readonly digest: string }): string =>
  `iac_${digest.slice(7, 39)}`;
