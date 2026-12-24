/**
 * Whether a question is about the world outside the checkout. A repository cannot show what runs,
 * who uses it or what it costs. The decision is made on wording alone, so it errs both ways:
 * `fixtures/live-state.json` has questions for each side.
 */
export interface Outside {
  readonly reason: string;
  /** False when the wording only suggests it. Source lines are then still worth showing. */
  readonly certain: boolean;
}

const STATE = "It asks about live state, which a repository does not record.";
const MAYBE =
  "It may ask about live state, which a repository does not record. Any lines shown here are only the code.";
const FIGURES = "It asks for usage or operating figures, which a repository does not record.";

const CERTAIN: readonly (readonly [string, RegExp])[] = [
  [
    STATE,
    /\b(?:right now|current (?:depth|signers?|balance|load)|at the moment|live traffic|in production (?:today|now)|actually (?:deployed|live)|yesterday|last (?:night|week|month|year)|this (?:week|month|year)|so far)\b/i,
  ],
  [
    FIGURES,
    /\b(?:how many (?:\w+ ){0,3}(?:users?|visitors?|collectors?|customers?|sales|sold|minted so|requests? (?:per|do|did|are)|signed up|registered)|(?:average|median|p9\d|9\dth percentile|peak|actual|monthly|daily) (?:\w+ ){0,3}(?:latency|response time|traffic|cost|bill|spend|revenue|requests?|users?|time|usage)|error rate|uptime|conversion rate|how much (?:\w+ ){0,3}(?:cost|earn|revenue|spend|paid))\b/i,
  ],
];

/** Places where the product runs, as opposed to places in the code. */
const PLACE = "(?:production|prod|staging|mainnet|the (?:live |public )?(?:site|website))";
const VERSION = "(?:commit|version|build|release|revision|sha|tag)";
const PEOPLE = "(?:customers?|users?|collectors?|artists?|people|anyone|anybody|visitors?)";

const WORDING: readonly RegExp[] = [
  /\b(?:(?:today|to date)(?=\s*\??$)|current (?:price|status)|currently (?:running|live|serving|deployed)|live (?:on|site|version))\b/i,
  /^(?:is|are|was|were) (?:it|(?:the |our )?(?:[\w-]+ ){0,3}[\w-]+) (?:up|down|live|running|deployed)\b(?! (?:by|through|with|from|using|via)\b)/i,
  /\bhas (?:it|the [\w -]+?) been deployed\b/i,
  /^(?:what|which) (?:is|are|was) (?:the |our )?deployed (?:version|(?:[\w-]+ ){0,4}address(?:es)?)\b/i,
  /^(?:what|who|is|are|was|were)\b.*\bdeployed to production\b/i,
  /^(?:has|have|did|was|were|is|are)\b.*\b(?:rolled out|gone live|went live|go live|in use by)\b/i,
  /^(?:has|have) (?:it|the|our|any)\b.*\b(?:shipped|launched|released)\b/i,
  /\b(?:shipped|launched|released) (?:to|for) (?:the )?(?:customers?|users?|public|everyone|production)\b/i,
  /\b(?:is|are) (?:\w+ ){0,2}(?:serving|handling|receiving) (?:\w+ ){0,2}(?:traffic|customers|users|visitors)\s*\??$/i,
  /^(?:what|where)\b.*\b(?:mainnet|testnet|sepolia|live|production|on-?chain) (?:[\w-]+ ){0,3}address(?:es)?\b/i,
  /^(?:what|which|at (?:what|which))\b.*\baddress(?:es)?\b.*\bon (?:the )?(?:base|ethereum|mainnet|testnet|sepolia)\b/i,
  new RegExp(
    `^(?:what|which) ${VERSION}\\b.*\\b(?:is|are|was) (?:\\w+ )?(?:running|live|deployed|serving)\\b`,
    "i",
  ),
  new RegExp(
    `^(?:what|which) ${VERSION}\\b.*\\b${PLACE} (?:run|runs|use|uses|serve|serves|on)\\b`,
    "i",
  ),
  new RegExp(`^(?:what|which) ${VERSION}\\b.*\\b(?:in|on|to) ${PLACE}\\s*\\??$`, "i"),
  new RegExp(`^what(?:'s| is| are)? (?:running |live |deployed )?(?:in|on) ${PLACE}\\s*\\??$`, "i"),
  new RegExp(
    `^(?:is|are|has|did|does)\\b.*\\b${PLACE}\\b.*\\b(?:broken|down|up|working|failing|crashed|healthy|stable|slow|behind|up to date|out of date|load|loading)\\s*\\??$`,
    "i",
  ),
  new RegExp(`^(?:did|has|have)\\b.*\\b${PLACE} (?:go|gone|been|come) (?:down|up|back)\\b`, "i"),
  // The result of the last run, not what the last run is.
  /^(?:did|has|have|is|was)\b.*\b(?:last|latest|most recent|previous|newest) (?:[\w-]+ )?(?:deploy(?:ment)?|release|build|run|rollout|migration|backup)\b(?: \w+){0,2} (?:succeed(?:ed)?|successful|fail(?:ed)?|pass(?:ed)?|finish(?:ed)?|complete[d]?|break|broken|green|go (?:out|through|well)|gone (?:out|through)|applied|happen(?:ed)?)\s*\??$/i,
  /^(?:did|has|have|is|was)\b.*\b(?:last|latest|most recent|previous|newest) (?:[\w-]+ )?(?:deploy(?:ment)?|release|build|run|rollout|migration|backup) (?:succeed|successful|fail|failed|pass|passed|finish|finished|green|applied)\b/i,
  /^when (?:was|did) (?:the |our )?(?:last|latest|most recent|previous|newest)\b/i,
  /^(?:is|are|was|were) (?!.*\b(?:considered|marked|treated|reported|counted|shown|called|declared)\b).*\b(?:healthy|unhealthy|online|offline|reachable|responding|degraded|operational|down)\s*\??$/i,
  new RegExp(
    `^(?:do|does|have|has|are|is|did) (?:any |the |our |many |some )?(?:real )?${PEOPLE} (?:already|yet|currently|still) (?:us(?:e|es|ed|ing)|mint(?:s|ed|ing)?|b(?:uy|uys|uying|ought)|pa(?:y|ys|id|ying))\\b`,
    "i",
  ),
  new RegExp(
    `^(?:have|has|did|do|does|are|is) (?:any |the |our |many |some )?(?:real )?${PEOPLE}\\b.*\\b(?:yet|already|these days)\\s*\\??$`,
    "i",
  ),
];

/** Asks where something is written, or which part of the code does it. */
const ABOUT_CODE = [
  /^(?:in )?(?:which|what) (?:[\w-]+ ){0,2}(?:files?|functions?|routes?|endpoints?|columns?|tables?|fields?|variables?|constants?|config\w*|workflows?|scripts?|tests?|schemas?|bindings?|handlers?|methods?|modules?|parameters?|branch|jobs?|steps?)\b/i,
  /^(?:how|why)\b/i,
  /^where (?:is|are|does|do) .*\b(?:read|stored|set|defined|declared|configured|computed|used|kept|come from|checked)\b/i,
  // A library in use, or something running inside a part of the code.
  /\bversion of (?:p5|three|node|playwright|solidity|solc|python|ruby|jekyll|astro|hono|wrangler|typescript|react|foundry|pnpm|npm)\b/i,
  /\b(?:configured|declared|defined|inherit(?:s|ed)?)\b/i,
];
/** "When" and "if" ask how the code behaves, unless a place is named. */
const CONDITION =
  /\S\s+(?:when|whenever|if|unless|before|after|until|while|during|each time|every time)\b/i;

export function outside(question: string): Outside | null {
  const text = question.trim();
  const certain = CERTAIN.find(([, pattern]) => pattern.test(text));
  if (certain !== undefined) return { reason: certain[0], certain: true };
  if (!WORDING.some((pattern) => pattern.test(text))) return null;
  if (ABOUT_CODE.some((pattern) => pattern.test(text))) return null;
  if (CONDITION.test(text) && !new RegExp(`\\b${PLACE}\\b`, "i").test(text)) return null;
  return { reason: MAYBE, certain: false };
}
