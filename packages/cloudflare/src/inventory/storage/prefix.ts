/** Whole folders only. No dots, so nothing like `../` can be written. */
export const PREFIX_SCHEMA = {
  type: "string",
  pattern: "^([A-Za-z0-9_-]+/)+$",
  maxLength: 256,
} as const;

/**
 * A grant names the folders of a bucket that may be counted next to the bucket's ID. Each has its
 * own entry, called `object_prefix` or `object_prefix_` and something. The final slash may be left
 * out, because a grant's entries can hold none. Without such an entry no folder is granted.
 */
export function isGrantedPrefix(ids: Readonly<Record<string, string>>, prefix: string): boolean {
  return Object.entries(ids)
    .filter(([name, folder]) => /^object_prefix(_[a-z_]+)?$/.test(name) && folder !== "")
    .some(([, folder]) => prefix.startsWith(folder.endsWith("/") ? folder : `${folder}/`));
}
