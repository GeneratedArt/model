/**
 * Seed mappings by permanent name. An entry is never edited or removed: works already
 * minted depend on it. A different rule gets a new name.
 */
export const GA_FIRST8 = "ga-first8-mulberry32/1";

/**
 * The mapping used by the GeneratedArt renderer and bundle SDK
 * (website 363e142f, workers/renderer/src/index.ts:25). Its quirks are recorded facts
 * about existing works, not recommendations: only the first eight hex digits matter,
 * short input is left-padded, and `parseInt` stops at the first non-hex character, so
 * the placeholder "0xpreview" becomes 0.
 */
export function gaFirst8(input: string): number {
  return parseInt(input.replace(/^0x/, "").slice(0, 8).padStart(8, "0"), 16) >>> 0;
}

const MAPPINGS = new Map<string, (input: string) => number>([[GA_FIRST8, gaFirst8]]);

/** Undefined when the mapping is not one we can recompute. */
export function mapSeed(mapping: string, input: string): number | undefined {
  return MAPPINGS.get(mapping)?.(input);
}

/** Mappings defined by an artist's own code. We record the claim and cannot check it. */
export const isArtistMapping = (mapping: string): boolean => mapping.startsWith("artist-defined/");
