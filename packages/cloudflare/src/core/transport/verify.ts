import {
  ConnectorError,
  requireProposed,
  type AliasDirectory,
  type Context,
  type HttpRequest,
  type MutationCall,
  type ResourceRef,
} from "../contracts/index.ts";
import type { ManifestEntry, OperationManifest } from "../operations/index.ts";
import { buildRequest, placeholders, plainCopy } from "./request.ts";

/** Which reference gives the IDs that an operation needs. */
export function pathOwner({ descriptor, body }: ManifestEntry, target: ResourceRef): ResourceRef {
  const { path, scope, transport } = descriptor;
  const confine = body?.confine;
  // Something that is about to be created has no ID yet, so only its scope is resolved.
  const inPath = transport === "rest" ? placeholders(path ?? "") : ["target"];
  const names = confine === undefined ? inPath : [...inPath, confine.targetId];
  const isScopeOnly = names.every((name) => name === "account_id" || name === "zone_id");
  return isScopeOnly && scope !== "none"
    ? { ...target, kind: scope, alias: target.scopeAlias }
    : target;
}

/**
 * For a signer that does not trust the process that calls it: whether these exact bytes are the
 * approved request. It builds the request again from the approved call and its own manifest and
 * directory. Whether the approval itself is in force is for the signer to know. Throws a
 * `ConnectorError`. Returns the request that was checked. Sign that one, because the caller may
 * change its own.
 */
export function requireSignable(input: {
  readonly request: HttpRequest;
  readonly call: MutationCall;
  readonly context: Context;
  readonly manifest: OperationManifest;
  readonly directory: AliasDirectory;
}): HttpRequest {
  const { context, manifest, directory } = input;
  // The answer is about one moment. A copy keeps getters and `toJSON` from telling two stories.
  const { request, call } = plainCopy({ request: input.request, call: input.call });
  requireProposed(call, (ref) => directory.resolve(context, ref));
  const entry = manifest.get(call.operationId);
  const owner = directory.resolve(context, pathOwner(entry, call.target));
  if (owner === null) throw new ConnectorError("policy_denied", "the target is not granted");
  const { method, url, headers, body } = buildRequest({
    ...{ entry, pathIds: owner.pathIds, body: call.body ?? {}, files: call.files ?? [] },
    params: manifest.checkQuery(entry.descriptor.id, call.params ?? {}),
  });
  const bytes = (one: HttpRequest["body"]) => Buffer.from(one ?? "");
  const names = Object.keys(headers);
  const isSame =
    request.method === method &&
    request.url === url &&
    bytes(request.body).equals(bytes(body)) &&
    Object.keys(request.headers).length === names.length &&
    names.every((name) => request.headers[name] === headers[name]);
  if (!isSame) throw new ConnectorError("plan_mismatch", "this is not the approved request");
  return request;
}
