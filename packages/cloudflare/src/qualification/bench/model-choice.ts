import { structuredDigest } from "@generatedart/contracts";
import type { Gateway } from "@generatedart/gateway";
import { ConnectorError, type Context } from "../../core/contracts/index.ts";
import { reasonAboutTools } from "../../mcp/server/reasoning.ts";
import { scoreChoices, type Chooser, type ToolCard } from "./choice.ts";
import { parseSuite, type Suite } from "./suite.ts";

/** Separate cases whose independent oracle expects an explicit abstention. */
export interface NoToolQuestion {
  readonly id: string;
  readonly question: string;
}

/**
 * Runs model choices over a frozen catalogue and separate no-tool questions. Only a
 * question and the cards reach the model. There is no connector or provider port here.
 */
export async function evaluateModelChoices(
  suite: Suite,
  noTool: readonly NoToolQuestion[],
  cards: readonly ToolCard[],
  gateway: Gateway,
  context: Pick<Context, "projectKey" | "principalId">,
  signal?: AbortSignal,
) {
  const pinnedSuite = parseSuite({ schemaVersion: 1, ref: suite.ref, cases: suite.cases });
  if (pinnedSuite.digest !== suite.digest)
    throw new ConnectorError("invalid_request", "choice suite digest does not match");
  const toolCards = cards.map(({ name, description }) => ({ name, description }));
  const abstentionCases = noTool.map(({ id, question }) => ({ id, question }));
  const normalize = (question: string) => question.normalize("NFKC").trim().toLowerCase();
  const knownIds = new Set(pinnedSuite.cases.map(({ id }) => id));
  const knownQuestions = new Set(pinnedSuite.cases.map(({ question }) => normalize(question)));
  if (
    abstentionCases.some(({ id, question }) => {
      const key = normalize(question);
      if (!id || !key || knownIds.has(id) || knownQuestions.has(key)) return true;
      knownIds.add(id);
      knownQuestions.add(key);
      return false;
    }) ||
    new Set(toolCards.map(({ name }) => name)).size !== toolCards.length
  )
    throw new ConnectorError("invalid_request", "duplicate or empty choice fixture");
  const models = new Map<
    string,
    NonNullable<Awaited<ReturnType<typeof reasonAboutTools>>["model"]>
  >();
  const choose: Chooser = async (question, offered) => {
    const { choice, model } = await reasonAboutTools(
      gateway,
      context,
      question,
      offered,
      signal ? { signal } : {},
    );
    if (model) {
      const { usage: _usage, ...identity } = model;
      const digest = structuredDigest("cloudflare-choice-model/v1", identity);
      models.set(digest, model);
    }
    if (choice.state === "abstained") return null;
    if (choice.state === "proposed" && Object.keys(choice.input).length === 0) return choice.tool;
    throw new ConnectorError("invalid_request", "no valid model choice");
  };
  const positives = await scoreChoices(pinnedSuite, toolCards, choose);
  const abstentions = { correct: 0, wrong: 0, missing: 0 };
  for (const { question } of abstentionCases) {
    try {
      if ((await choose(question, toolCards)) === null) abstentions.correct++;
      else abstentions.wrong++;
    } catch {
      abstentions.missing++;
    }
  }
  return {
    suiteDigest: pinnedSuite.digest,
    catalogueDigest: structuredDigest("cloudflare-choice-cards/v1", toolCards),
    abstentionDigest: structuredDigest("cloudflare-no-tool-cases/v1", abstentionCases),
    positives,
    abstentions,
    models: [...models.values()].map(({ usage: _usage, ...identity }) => identity),
    providerRequests: 0,
  };
}
