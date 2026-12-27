import { ConnectorError } from "../../core/contracts/index.ts";
import { evaluateConnector, type Evaluation } from "../bench/index.ts";
import { type Certification, type RealPorts, runReal } from "./run.ts";

export type Mode = "mock" | "real_read" | "dev_write" | "production";

export interface CertifyRequest {
  /** A suite of #101. Only the mock mode uses it. */
  readonly suiteRef: string;
  readonly mode?: Mode;
  /** The name of a scope that the host keeps. Never the scope itself. */
  readonly scopeRef?: string | null;
}

export type CertifyResult =
  | { readonly mode: "mock"; readonly evaluation: Evaluation; readonly qualifiesLive: false }
  | { readonly mode: "real_read" | "dev_write"; readonly certification: Certification };

/**
 * `certify_connector`. Without a mode it is a synthetic run. A real mode needs ports that only a
 * trusted host can give, and there is no way from a refused real run to a synthetic result.
 */
export async function certifyConnector(
  { suiteRef, mode = "mock", scopeRef = null }: CertifyRequest,
  facts: { readonly revision: string; readonly preparedBy: string },
  options: { readonly real?: RealPorts; readonly signal?: AbortSignal } = {},
): Promise<CertifyResult> {
  const refuse = (code: "invalid_request" | "policy_denied", reason: string): ConnectorError =>
    new ConnectorError(code, reason);
  switch (mode) {
    case "mock": {
      if (scopeRef !== null) throw refuse("invalid_request", "/scopeRef: a mock run has none");
      const evaluation = await evaluateConnector(
        { suiteRef, revision: facts.revision },
        options.signal === undefined ? {} : { signal: options.signal },
      );
      return { mode, evaluation, qualifiesLive: false };
    }
    case "real_read":
    case "dev_write": {
      if (options.real === undefined)
        throw refuse("policy_denied", "real modes are not available here");
      if (scopeRef === null) throw refuse("invalid_request", "/scopeRef: missing");
      const request = { mode, scopeRef, preparedBy: facts.preparedBy };
      return { mode, certification: await runReal(request, options.real, options.signal) };
    }
    case "production":
      // It is rehearsed in development. Each real change needs a decision of its own.
      throw refuse("policy_denied", "production is only rehearsed");
    default:
      throw refuse("invalid_request", "/mode: unknown");
  }
}
