import { type Json, type JsonObject, isObject } from "./json.ts";
import { MockViolation } from "./ports.ts";
import { type Account, EPOCH } from "./seed.ts";

/** One field of a parsed query. */
export interface Field {
  readonly name: string;
  readonly alias: string;
  readonly args: JsonObject;
  readonly fields: readonly Field[];
}

/** The reason a real server would give for refusing the query, with its status. */
export class GraphqlError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "GraphqlError";
    this.status = status;
    this.code = code;
  }
}

const TOKEN =
  /\s*(?:,\s*)*(\.\.\.|[A-Za-z_]\w*|\$[A-Za-z_]\w*|"(?:[^"\\\n]|\\.)*"|-?\d+(?:\.\d+)?|[{}()[\]:!=@])/uy;

/**
 * Parse the part of GraphQL that analytics queries use: one `query`, arguments, variables,
 * aliases and nested fields. Mutations, fragments and directives break the contract.
 */
export function parseQuery(source: string, variables: JsonObject): readonly Field[] {
  const tokens = tokenize(source);
  let position = 0;
  const peek = (): string | undefined => tokens[position];
  const next = (): string => {
    const token = tokens[position];
    if (token === undefined) throw new GraphqlError(400, "query contains error, please review it");
    position += 1;
    return token;
  };
  const expect = (wanted: string): void => {
    if (next() !== wanted) throw new GraphqlError(400, "query contains error, please review it");
  };

  const parseValue = (): Json => {
    const token = next();
    if (token.startsWith("$")) {
      const name = token.slice(1);
      const given = variables[name];
      if (given === undefined) throw new GraphqlError(400, "error parsing args: missing variable");
      return given;
    }
    if (token === "{") {
      const object: JsonObject = {};
      while (peek() !== "}") {
        const key = next();
        expect(":");
        object[key] = parseValue();
      }
      next();
      return object;
    }
    if (token === "[") {
      const items: Json[] = [];
      while (peek() !== "]") items.push(parseValue());
      next();
      return items;
    }
    if (token === "true" || token === "false") return token === "true";
    if (token === "null") return null;
    if (token.startsWith('"')) return JSON.parse(token) as string;
    if (/^-?\d/u.test(token)) return Number(token);
    if (/^[A-Za-z_]/u.test(token)) return token;
    throw new GraphqlError(400, "error parsing args");
  };

  const parseFields = (depth: number): Field[] => {
    if (depth > 12) throw new GraphqlError(400, "query contains error, please review it");
    expect("{");
    const fields: Field[] = [];
    while (peek() !== "}") {
      let name = next();
      if (name === "..." || name === "@") throw new MockViolation("graphql_unsupported", "query");
      let alias = name;
      if (peek() === ":") {
        next();
        name = next();
      } else {
        alias = name;
      }
      const args: JsonObject = {};
      if (peek() === "(") {
        next();
        while (peek() !== ")") {
          const key = next();
          expect(":");
          args[key] = parseValue();
        }
        next();
      }
      fields.push({ name, alias, args, fields: peek() === "{" ? parseFields(depth + 1) : [] });
    }
    next();
    return fields;
  };

  if (peek() === "mutation" || peek() === "subscription" || peek() === "fragment") {
    throw new MockViolation("graphql_unsupported", "query");
  }
  if (peek() === "query") {
    while (peek() !== undefined && peek() !== "{") next();
  }
  const fields = parseFields(0);
  if (peek() !== undefined) throw new MockViolation("graphql_unsupported", "query");
  return fields;
}

function tokenize(source: string): string[] {
  const tokens: string[] = [];
  const text = source.replace(/#[^\n]*/gu, "");
  TOKEN.lastIndex = 0;
  let end = 0;
  for (let match = TOKEN.exec(text); match !== null; match = TOKEN.exec(text)) {
    tokens.push(match[1] ?? "");
    end = TOKEN.lastIndex;
  }
  if (text.slice(end).replace(/[\s,]/gu, "") !== "") {
    throw new GraphqlError(400, "query contains error, please review it");
  }
  return tokens;
}

const ACCOUNT_DATASETS: Readonly<Record<string, (owner: Account) => JsonObject[]>> = {
  workersInvocationsAdaptive: (owner) =>
    hours(24, (hour) => ({
      sum: { requests: 100 + hour, errors: hour === 20 ? 40 : 1, subrequests: 10 },
      quantiles: { cpuTimeP50: 900 + hour, cpuTimeP99: 4000 + hour * 10 },
      dimensions: {
        datetimeHour: at(hour),
        scriptName: "gallery-api",
        status: hour === 20 ? "scriptThrewException" : "success",
        scriptVersion: `${owner.idPrefix}-version`,
      },
    })),
  d1AnalyticsAdaptiveGroups: (owner) =>
    hours(24, (hour) => ({
      sum: { readQueries: 50 + hour, writeQueries: 5, rowsRead: 1000, rowsWritten: 10 },
      dimensions: { datetimeHour: at(hour), databaseId: `${owner.idPrefix}-database` },
    })),
};

const ZONE_DATASETS: Readonly<Record<string, (owner: Account) => JsonObject[]>> = {
  httpRequestsAdaptiveGroups: (owner) =>
    hours(24, (hour) => ({
      count: 1000 + hour,
      sum: { edgeResponseBytes: 1_000_000, visits: 100 },
      dimensions: {
        datetimeHour: at(hour),
        edgeResponseStatus: hour === 20 ? 500 : 200,
        clientRequestHTTPHost: owner.zones[0]?.name ?? "",
      },
    })),
  firewallEventsAdaptiveGroups: () =>
    hours(24, (hour) => ({
      count: hour,
      dimensions: { datetimeHour: at(hour), action: "block", source: "firewallCustom" },
    })),
};

function hours(count: number, make: (hour: number) => JsonObject): JsonObject[] {
  return Array.from({ length: count }, (_, hour) => make(hour));
}

function at(hour: number): string {
  return new Date(EPOCH - (24 - hour) * 3_600_000).toISOString().replace(".000Z", "Z");
}

const COMPARE: Readonly<Record<string, (row: string, limit: string) => boolean>> = {
  _geq: (row, limit) => row >= limit,
  _gt: (row, limit) => row > limit,
  _leq: (row, limit) => row <= limit,
  _lt: (row, limit) => row < limit,
  "": (row, limit) => row === limit,
};

export interface Scope {
  readonly account: Account;
  readonly allowedZoneIds: readonly string[];
}

/** Answer a parsed query. Only the fields that were asked for come back. */
export function answer(fields: readonly Field[], scope: Scope): JsonObject {
  const data: JsonObject = {};
  for (const viewer of fields) {
    if (viewer.name !== "viewer") throw new GraphqlError(400, `unknown field ${viewer.name}`);
    data[viewer.alias] = Object.fromEntries(
      viewer.fields.map((field) => [field.alias, answerScope(field, scope)]),
    );
  }
  return data;
}

function answerScope(field: Field, scope: Scope): Json {
  const filter = field.args["filter"];
  const tag = field.name === "accounts" ? "accountTag" : "zoneTag";
  if (field.name !== "accounts" && field.name !== "zones") {
    throw new GraphqlError(400, `unknown field ${field.name}`);
  }
  if (!isObject(filter)) throw new GraphqlError(400, "error parsing args: filter is required");
  const many = filter[`${tag}_in`];
  const ids = Array.isArray(many) ? many : [filter[tag] ?? null];
  const limit = field.name === "accounts" ? 1 : 10;
  if (ids.length > limit) {
    throw new GraphqlError(429, "in combination, your request queries too many zones and accounts");
  }
  for (const id of ids) {
    if (typeof id !== "string") throw new GraphqlError(400, `error parsing args: ${tag}`);
    const allowed =
      field.name === "accounts" ? id === scope.account.id : scope.allowedZoneIds.includes(id);
    if (!allowed) {
      throw new GraphqlError(
        403,
        field.name === "accounts"
          ? "not authorized for that account"
          : "zones [...] are not authorized",
        "authz",
      );
    }
  }
  const datasets = field.name === "accounts" ? ACCOUNT_DATASETS : ZONE_DATASETS;
  return ids.map((id) =>
    Object.fromEntries(
      field.fields.map((node) => {
        if (node.name === tag) return [node.alias, id];
        return [node.alias, answerDataset(node, datasets[node.name]?.(scope.account))];
      }),
    ),
  );
}

function answerDataset(node: Field, rows: readonly JsonObject[] | undefined): Json {
  if (rows === undefined) throw new GraphqlError(400, `unknown field ${node.name}`);
  const limit = node.args["limit"];
  if (typeof limit !== "number" || limit < 1 || limit > 10_000) {
    throw new GraphqlError(400, "limit must be positive number and not greater than 10000");
  }
  if (node.fields.length === 0) throw new GraphqlError(400, "object field must have selections");
  const filter = isObject(node.args["filter"]) ? node.args["filter"] : {};
  return rows
    .filter((row) =>
      Object.entries(filter).every(([key, limitValue]) => keep(row, key, limitValue)),
    )
    .slice(0, limit)
    .map((row) => project(row, node.fields));
}

function keep(row: JsonObject, key: string, wanted: Json): boolean {
  const suffix = /(?:_geq|_gt|_leq|_lt)$/u.exec(key)?.[0] ?? "";
  const name = suffix === "" ? key : key.slice(0, -suffix.length);
  const dimensions = isObject(row["dimensions"]) ? row["dimensions"] : {};
  const found = name === "datetime" ? dimensions["datetimeHour"] : dimensions[name];
  if (found === undefined) throw new GraphqlError(400, `unknown field ${name}`);
  if (typeof found === "number") return suffix === "" && found === wanted;
  return typeof found === "string" && COMPARE[suffix]?.(found, plain(wanted)) === true;
}

/** Times compare as text, so `...00.000Z` and `...00Z` must read the same. */
function plain(wanted: Json): string {
  return typeof wanted === "string" ? wanted.replace(/\.0+Z$/u, "Z") : JSON.stringify(wanted);
}

function project(value: JsonObject, fields: readonly Field[]): JsonObject {
  const result: JsonObject = {};
  for (const field of fields) {
    const found = value[field.name];
    if (found === undefined) throw new GraphqlError(400, `unknown field ${field.name}`);
    if (isObject(found)) {
      if (field.fields.length === 0)
        throw new GraphqlError(400, "object field must have selections");
      result[field.alias] = project(found, field.fields);
    } else {
      if (field.fields.length > 0) {
        throw new GraphqlError(400, "scalar fields must have no selections");
      }
      result[field.alias] = found;
    }
  }
  return result;
}
