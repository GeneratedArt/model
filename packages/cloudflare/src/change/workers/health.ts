import {
  type Clock,
  ConnectorError,
  type HttpPort,
  refKey,
  type ResourceRef,
} from "../../core/contracts/index.ts";
import type { HealthCheck } from "./kinds.ts";

/** Where a Worker says how it is. The owner registers it. No plan or tool can name an address. */
export interface HealthEndpoint {
  readonly worker: ResourceRef;
  readonly url: string;
}

const REQUEST_MS = 5_000;
/** One good answer can come from the version that is about to go. */
const ANSWERS = 3;

function checked(text: string): string {
  const url = URL.canParse(text) ? new URL(text) : null;
  // Written exactly as it is sent, so that a reviewer sees where the request goes.
  const isPlain =
    url?.protocol === "https:" && url.username + url.password + url.search + url.hash === "";
  if (!isPlain || url.href !== text) throw new TypeError("a health endpoint has an unusable URL");
  return text;
}

/**
 * Asks the registered endpoint of a Worker, three times in a row. Only 2xx is healthy. A
 * redirect is not followed and not healthy. No answer, a slow one or no endpoint is `unknown`.
 * It sends no credential and does not read the body. With split traffic nobody can tell which
 * version answered.
 */
export function endpointHealth(ports: {
  readonly http: HttpPort;
  readonly clock: Pick<Clock, "after">;
  readonly endpoints: readonly HealthEndpoint[];
}): HealthCheck {
  const { http, clock } = ports;
  if (!http.synthetic) {
    throw new ConnectorError("operation_disabled", "health is asked only of a fixture");
  }
  const urls = new Map(ports.endpoints.map(({ worker, url }) => [refKey(worker), checked(url)]));
  if (urls.size !== ports.endpoints.length) throw new TypeError("a Worker has two endpoints");

  const ask = async (url: string): Promise<number | null> => {
    const controller = new AbortController();
    const { signal } = controller;
    let cancel = () => {};
    try {
      const late = new Promise<null>((resolve) => {
        cancel = clock.after(REQUEST_MS, () => {
          resolve(null);
        });
      });
      const request = { method: "GET", url, headers: { accept: "*/*" }, body: null } as const;
      const answered = http.send(request, signal).then(
        ({ status }) => status,
        () => null,
      );
      return await Promise.race([answered, late]);
    } finally {
      cancel();
      // Ends a slow request, and an answer whose body nobody reads.
      controller.abort();
    }
  };

  return async (target) => {
    const url = urls.get(refKey(target));
    if (url === undefined) return "unknown";
    for (let i = 0; i < ANSWERS; i += 1) {
      const status = await ask(url);
      if (status === null) return "unknown";
      if (status < 200 || status > 299) return "unhealthy";
    }
    return "healthy";
  };
}
