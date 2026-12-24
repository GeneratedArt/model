import { CLASSIFICATIONS } from "@generatedart/contracts";
import { GatewayError } from "./errors.ts";
import { type GatewayRequest, ROUTE_OPERATIONS } from "./types.ts";

const MAX_IMAGES = 16;
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;
const PRINCIPAL_ROLES: readonly unknown[] = [
  "owner",
  "reader",
  "writer",
  "runner",
  "verifier",
] satisfies GatewayRequest["principal"]["role"][];
const MESSAGE_ROLES = ["system", "user", "assistant", "tool"];

export const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;

function bad(reason: string): never {
  throw new GatewayError("invalid_request", reason);
}

type Fields = Readonly<Record<string, unknown>>;

function object(value: unknown, reason: string): Fields {
  if (typeof value !== "object" || value === null || Array.isArray(value)) bad(reason);
  return value as Fields;
}

/** Rejects a property nobody reads, such as a misspelled limit that would be ignored. */
function closed(value: Fields, ...known: string[]): void {
  if (!Object.keys(value).every((key) => known.includes(key))) bad("unknown_property");
}

function strings(value: unknown, reason: string): void {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) bad(reason);
}

/**
 * Copies a request and checks its shape, whatever its static type claimed. The copy cannot
 * change after it was checked. Message content must be a plain string: a structured part,
 * such as an image URL, would otherwise pass through to the runtime.
 */
export function readRequest(value: unknown): GatewayRequest {
  let copy: unknown;
  try {
    copy = structuredClone(value);
  } catch {
    bad("not_plain_data");
  }
  const request = object(copy, "malformed");
  const input = object(request["input"], "malformed");
  const principal = object(request["principal"], "malformed");
  closed(
    request,
    ...["project", "principal", "classification", "purpose", "route", "input"],
    ...["contextLimit", "deadlineMs", "budget", "sampling"],
  );
  closed(principal, "id", "role");
  closed(object(request["budget"], "malformed"), "maxOutputTokens", "maxAttempts");
  if (request["sampling"] !== undefined) {
    closed(object(request["sampling"], "malformed"), "temperature", "seed");
  }
  const names = [request["project"], request["purpose"], principal["id"]];
  strings(names, "malformed");
  if (names.includes("")) bad("malformed");
  if (!PRINCIPAL_ROLES.includes(principal["role"])) bad("unknown_role");

  if (typeof request["route"] !== "string" || !Object.hasOwn(ROUTE_OPERATIONS, request["route"])) {
    bad("unknown_route");
  }
  if (!(CLASSIFICATIONS as readonly unknown[]).includes(request["classification"])) {
    bad("unknown_classification");
  }
  switch (input["operation"]) {
    case "embed":
      closed(input, "operation", "inputs");
      strings(input["inputs"], "input_not_text");
      break;
    case "rerank":
      closed(input, "operation", "query", "documents");
      strings([input["query"]], "input_not_text");
      strings(input["documents"], "input_not_text");
      break;
    case "generate":
    case "propose_tool":
    case "inspect_image": {
      const extra = { generate: [], propose_tool: ["tools"], inspect_image: ["images"] };
      closed(input, "operation", "messages", ...extra[input["operation"]]);
      if (!Array.isArray(input["messages"])) bad("malformed");
      for (const item of input["messages"] as unknown[]) {
        const message = object(item, "malformed");
        closed(message, "role", "content");
        const { role, content } = message;
        if (!(MESSAGE_ROLES as unknown[]).includes(role)) bad("unknown_message_role");
        if (typeof content !== "string") bad("input_not_text");
      }
      if (input["operation"] === "propose_tool") strings(input["tools"], "malformed");
      if (input["operation"] === "inspect_image") {
        if (!Array.isArray(input["images"])) bad("malformed");
        for (const item of input["images"] as unknown[]) {
          const image = object(item, "malformed");
          closed(image, "mediaType", "bytes");
          const { mediaType, bytes } = image;
          if (mediaType !== "image/png" && mediaType !== "image/jpeg") bad("image_type");
          if (!(bytes instanceof Uint8Array)) bad("malformed");
        }
      }
      break;
    }
    default:
      bad("unknown_operation");
  }
  return request as unknown as GatewayRequest;
}

/** Limits and combinations that a well-formed request can still get wrong. */
export function requireValid(request: GatewayRequest): void {
  const { input, budget, sampling } = request;
  if (!ROUTE_OPERATIONS[request.route].includes(input.operation)) bad("operation_not_on_route");
  if (!isCount(request.contextLimit)) bad("context_limit");
  // Timers take a signed 32-bit delay and fire immediately beyond it.
  if (!(request.deadlineMs > 0 && request.deadlineMs <= 0x7fffffff)) bad("deadline");
  if (!isCount(budget.maxOutputTokens)) bad("output_budget");
  if (!isCount(budget.maxAttempts) || budget.maxAttempts > 10) bad("attempt_budget");
  if (
    sampling?.temperature !== undefined &&
    !(Number.isFinite(sampling.temperature) && sampling.temperature >= 0)
  ) {
    bad("temperature");
  }
  if (sampling?.seed !== undefined && !Number.isSafeInteger(sampling.seed)) bad("seed");
  switch (input.operation) {
    case "embed":
      if (input.inputs.length === 0) bad("empty_input");
      break;
    case "rerank":
      if (input.documents.length === 0) bad("empty_input");
      break;
    default:
      if (input.messages.length === 0) bad("empty_input");
      if (input.operation === "propose_tool" && input.tools.length === 0) bad("no_tools");
      if (input.operation !== "inspect_image") break;
      if (input.images.length === 0) bad("no_images");
      if (input.images.length > MAX_IMAGES) bad("too_many_images");
      for (const { bytes, mediaType } of input.images) {
        if (bytes.length > MAX_IMAGE_BYTES) bad("image_too_large");
        const magic = mediaType === "image/png" ? [0x89, 0x50, 0x4e, 0x47] : [0xff, 0xd8, 0xff];
        if (!magic.every((byte, i) => bytes[i] === byte)) bad("image_type_mismatch");
      }
  }
}
