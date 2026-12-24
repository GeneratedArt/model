import type { ChatCall, Message } from "./types.ts";

/** Room for role markers and template text that a byte count of the content cannot see. */
const MESSAGE_OVERHEAD = 16;

/**
 * An upper bound on prompt tokens for byte-level tokenizers, which use at least one byte per
 * token. It overstates English text by about four times, so prefer an exact count.
 */
export function tokenUpperBound(messages: readonly Pick<Message, "content">[]): number {
  return messages.reduce((n, m) => n + Buffer.byteLength(m.content) + MESSAGE_OVERHEAD, 0);
}

export function chatUpperBound(call: ChatCall): number {
  const tools = call.tools.length === 0 ? 0 : Buffer.byteLength(JSON.stringify(call.tools));
  return tokenUpperBound(call.messages) + tools;
}

export interface ContextItem {
  readonly id: string;
  readonly tokens: number;
  /** Lower goes first. Ties keep input order. */
  readonly priority: number;
  readonly required: boolean;
}

export interface ContextPlan {
  readonly included: readonly string[];
  readonly omitted: readonly string[];
  readonly tokens: number;
}

/**
 * Chooses whole items that fit a token limit. Required items go in first, and the plan fails
 * (null) if they do not fit. Nothing is truncated, and everything left out is listed.
 */
export function planContext(items: readonly ContextItem[], limit: number): ContextPlan | null {
  const order = items
    .map((item, index) => ({ item, index }))
    .sort(
      (a, b) =>
        Number(b.item.required) - Number(a.item.required) ||
        a.item.priority - b.item.priority ||
        a.index - b.index,
    );
  const chosen = new Set<number>();
  let tokens = 0;
  for (const { item, index } of order) {
    if (tokens + item.tokens <= limit) {
      chosen.add(index);
      tokens += item.tokens;
    } else if (item.required) return null;
  }
  return {
    included: items.filter((_, i) => chosen.has(i)).map((item) => item.id),
    omitted: items.filter((_, i) => !chosen.has(i)).map((item) => item.id),
    tokens,
  };
}
