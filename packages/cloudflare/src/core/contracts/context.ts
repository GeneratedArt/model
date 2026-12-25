import { isTimestamp } from "@generatedart/contracts";
import { ConnectorError } from "./errors.ts";
import { ENVIRONMENTS, type Environment } from "./resource.ts";
import { compileSchema } from "./schema.ts";

/** Who is asking, for which project, and until when. The host fills this in, never a model. */
export interface Context {
  readonly projectKey: string;
  readonly principalId: string;
  readonly environment: Environment;
  readonly requestId: string;
  /** UTC instant with milliseconds. Nothing is sent after it. */
  readonly deadline: string;
}

const check = compileSchema<Context>({
  type: "object",
  additionalProperties: false,
  required: ["projectKey", "principalId", "environment", "requestId", "deadline"],
  properties: {
    projectKey: { type: "string", pattern: "^[a-z][a-z0-9-]{0,62}$" },
    principalId: { type: "string", pattern: "^[a-z][a-z0-9:_-]{0,126}$" },
    environment: { enum: [...ENVIRONMENTS] },
    requestId: { type: "string", pattern: "^[A-Za-z0-9_-]{8,64}$" },
    deadline: { type: "string" },
  },
});

const issued = new WeakSet();

/** Called by the host after it authenticated the caller. */
export function createContext(fields: Context): Context {
  const context = Object.freeze({ ...check(fields) });
  if (!isTimestamp(context.deadline)) {
    throw new ConnectorError("invalid_request", "/deadline: not a UTC instant");
  }
  issued.add(context);
  return context;
}

/**
 * Accepts only an object that `createContext` made in this process. Parsed JSON with the same
 * fields, such as tool arguments, does not pass.
 */
export function requireContext(value: unknown): Context {
  if (typeof value !== "object" || value === null || !issued.has(value)) {
    throw new ConnectorError("policy_denied", "the context was not made by the host");
  }
  return value as Context;
}
