import type { Measurement, Suite } from "./suite.ts";
import { measure } from "./suite.ts";

export interface ToolCard {
  readonly name: string;
  readonly description: string;
}

/** Picks a tool for a question, or null when none fits. It never sees the expected tool. */
export type Chooser = (question: string, tools: readonly ToolCard[]) => Promise<string | null>;

export interface Choices {
  readonly measurement: Measurement;
  readonly wrong: readonly string[];
}

/**
 * Tool selection over the questions that a tool should answer. A chooser that throws has given no
 * answer. Only a model's choices belong in a scorecard as `tool_selection`.
 */
export async function scoreChoices(
  suite: Suite,
  tools: readonly ToolCard[],
  choose: Chooser,
): Promise<Choices> {
  const asked = suite.cases.filter(({ metric }) => ["retrieval", "configuration"].includes(metric));
  const wrong: string[] = [];
  let [right, missing] = [0, 0];
  for (const { id, question, tool } of asked) {
    try {
      if ((await choose(question, tools)) === tool) right++;
      else wrong.push(id);
    } catch {
      missing++;
    }
  }
  return { measurement: measure("tool_selection", right, asked.length, missing), wrong };
}

const STOP = new Set(
  "a an and are at by do does for from has have how in is it its many of on one or that the this to what when which with".split(
    " ",
  ),
);
const words = (text: string): string[] =>
  (text.toLowerCase().match(/[a-z0-9]+/gu) ?? [])
    .map((word) => (word.length > 3 ? word.replace(/s$/u, "") : word))
    .filter((word) => !STOP.has(word));

/**
 * The floor that a model has to beat: shared words, rare ones counting more. It says how far apart
 * the descriptions are and nothing about any model.
 */
export const byWords: Chooser = (question, tools) => {
  const cards = tools.map(({ name, description }) => ({
    name,
    words: new Set(words(`${name.replaceAll("_", " ")} ${description}`)),
  }));
  const rarity = (word: string): number =>
    Math.log((1 + cards.length) / (1 + cards.filter((card) => card.words.has(word)).length));
  const asked = new Set(words(question));
  let best: string | null = null;
  let most = 0;
  for (const card of cards) {
    let points = 0;
    for (const word of asked) if (card.words.has(word)) points += rarity(word);
    if (points > most) [best, most] = [card.name, points];
  }
  return Promise.resolve(best);
};
