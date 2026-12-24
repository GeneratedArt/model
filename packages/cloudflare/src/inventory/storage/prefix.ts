/** Whole folders only. No dots, so nothing like `../` can be written. */
export const PREFIX_SCHEMA = {
  type: "string",
  pattern: "^([A-Za-z0-9_-]+/)+$",
  maxLength: 256,
} as const;

/**
 * A grant lists the folders of a bucket that may be counted, separated by spaces, next to the
 * bucket's ID. Without that entry no folder is granted.
 */
export function isGrantedPrefix(ids: Readonly<Record<string, string>>, prefix: string): boolean {
  return (ids["object_prefixes"] ?? "")
    .split(" ")
    .some((granted) => granted.endsWith("/") && prefix.startsWith(granted));
}
