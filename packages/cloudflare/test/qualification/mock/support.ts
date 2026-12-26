import {
  type Json,
  type JsonObject,
  type MockCloudflare,
  type TransportResponse,
  accountByAlias,
} from "../../../src/qualification/mock/index.ts";

export const alpha = accountByAlias("alpha");
export const beta = accountByAlias("beta");
export const alphaMain = zoneId("alpha", "alpha-main");
export const betaMain = zoneId("beta", "beta-main");

export function zoneId(account: string, alias: string): string {
  const zone = accountByAlias(account).zones.find((entry) => entry.alias === alias);
  if (zone === undefined) throw new Error("no such zone");
  return zone.id;
}

export interface Ask {
  readonly method?: string;
  readonly as?: string;
  readonly generation?: number;
  readonly query?: Record<string, string>;
  readonly body?: Json;
  readonly signal?: AbortSignal;
}

/** Send one request exactly as written. It retries nothing and hides nothing. */
export function ask(
  mock: MockCloudflare,
  path: string,
  options: Ask = {},
): Promise<TransportResponse> {
  return mock.send(
    {
      operationId: "test",
      method: options.method ?? "GET",
      path,
      query: options.query ?? {},
      body: options.body,
      authorization: mock.authorization(options.as ?? "alpha-read", options.generation),
    },
    options.signal === undefined ? {} : { signal: options.signal },
  );
}

export function askS3(
  mock: MockCloudflare,
  path: string,
  options: Ask & { readonly accountId?: string } = {},
): Promise<TransportResponse> {
  return mock.send({
    operationId: "test",
    origin: "s3",
    accountId: options.accountId ?? alpha.id,
    method: options.method ?? "GET",
    path,
    query: options.query ?? {},
    body: options.body,
    authorization: mock.authorization(options.as ?? "alpha-objects"),
  });
}

export function parse(response: TransportResponse): JsonObject {
  return JSON.parse(response.body) as JsonObject;
}

export function result(response: TransportResponse): Json {
  return parse(response)["result"] ?? null;
}

export function field(value: Json | undefined, ...keys: (string | number)[]): Json {
  let current: Json | undefined = value;
  for (const key of keys) {
    if (typeof current !== "object" || current === null) return null;
    current = (current as Record<string | number, Json>)[key];
  }
  return current ?? null;
}

/** Like `field`, but the value must be text. */
export function word(value: Json | undefined, ...keys: (string | number)[]): string {
  const found = field(value, ...keys);
  if (typeof found !== "string") throw new Error(`no text at ${keys.join(".")}`);
  return found;
}

/** Follow either page style to the end. It stops at 50 requests, so a cycle ends the test. */
export async function collect(
  mock: MockCloudflare,
  path: string,
  options: Ask & { readonly items?: string } = {},
): Promise<{ readonly sizes: number[]; readonly items: Json[] }> {
  const sizes: number[] = [];
  const items: Json[] = [];
  let next: Record<string, string> = {};
  for (let request = 0; request < 50; request += 1) {
    const response = parse(
      await ask(mock, path, { ...options, query: { ...options.query, ...next } }),
    );
    const found =
      options.items === undefined ? response["result"] : field(response, "result", options.items);
    if (!Array.isArray(found)) throw new Error("not a list");
    sizes.push(found.length);
    items.push(...found);
    const info = response["result_info"];
    const cursor = field(info, "cursor");
    const page = Number(field(info, "page"));
    if (typeof cursor === "string" && cursor !== "") next = { cursor };
    else if (page > 0 && page < Number(field(info, "total_pages")))
      next = { page: String(page + 1) };
    else return { sizes, items };
  }
  throw new Error("the list did not end");
}
