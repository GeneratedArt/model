import type { JsonObject } from "../../change/planner/index.ts";
import type { ResourceRef } from "../../core/contracts/index.ts";
import type { Observed, Value } from "../engine/index.ts";
import type { SecurityProfile } from "../rules/index.ts";

/** What to do about one condition. Every text here is ours. */
export interface Recipe {
  /** Null when no change of Cloudflare's configuration fixes it. */
  readonly change: { readonly changeKind: string; readonly desiredSpec: JsonObject } | null;
  /** Where the work is done when `change` is null. */
  readonly by: "change" | "repository" | "person";
  readonly summary: string;
  readonly affects: readonly string[];
  /** In this order. */
  readonly steps: readonly string[];
  readonly alternatives: readonly string[];
  readonly rollback: string;
}

type Draft = Omit<Recipe, "by" | "change"> & {
  readonly by?: "repository" | "person";
  readonly change?: Recipe["change"];
};
const recipe = (draft: Draft): Recipe => ({
  change: null,
  by: draft.change == null ? (draft.by ?? "person") : "change",
  ...draft,
});

const json = (value: Value | undefined) => value ?? null;
const BACK =
  "Set the previous values again. This brings the weakness back, so do it only for a fault.";
const zone = "every proxied hostname of the zone";

function setting(value: Value | undefined, rest: Omit<Draft, "change" | "rollback">) {
  const desiredSpec = { value: json(value) };
  return recipe({
    ...{ ...rest, rollback: BACK, change: { changeKind: "zone.setting", desiredSpec } },
  });
}

/** Records of other types are not planned by any lane. */
const PLANNED_TYPES: readonly string[] = ["A", "AAAA", "CNAME", "TXT"];
/** The provider chooses the time to live. It is the only value for a proxied record. */
const AUTOMATIC_TTL = 1;

/** The approved record, if there is one that can be planned. */
function dnsChange(profile: SecurityProfile, resource: ResourceRef): Recipe["change"] {
  const zoneProfile = profile.zones.find((z) => z.alias === resource.scopeAlias);
  const want = zoneProfile?.dns?.find((r) => r.alias === resource.alias);
  if (want?.target == null || !PLANNED_TYPES.includes(want.type)) return null;
  const { proxied, target: targetAlias } = want;
  return { changeKind: "dns.record", desiredSpec: { targetAlias, ttl: AUTOMATIC_TTL, proxied } };
}

type Maker = (observed: Observed, profile: SecurityProfile) => Recipe | null;

/** By rule and condition. A condition that names something ends with `*`. */
const RECIPES: Readonly<Record<string, Maker>> = {
  "cf.tls.ssl_mode/ssl_mode_too_weak": ({ expected }) =>
    setting(expected["ssl"], {
      summary: "Raise the encryption mode between Cloudflare and the origin.",
      affects: [zone],
      steps: [
        "Check that the origin serves HTTPS with a certificate that Cloudflare accepts.",
        "Change the mode.",
        "Open one page of every hostname and look for errors 525 and 526.",
      ],
      alternatives: ["Move single hostnames first with a configuration rule."],
    }),
  "cf.tls.min_version/min_tls_too_low": ({ expected }) =>
    setting(expected["min_tls_version"], {
      summary: "Raise the oldest TLS version that visitors may use.",
      affects: [zone, "clients that support only older versions"],
      steps: ["Look up how many visitors still use an older version.", "Change the version."],
      alternatives: ["Set the version for single hostnames first."],
    }),
  "cf.tls.https_only/http_allowed": () =>
    setting("on", {
      summary: "Redirect every HTTP request to HTTPS.",
      affects: [zone, "clients that call the API over HTTP with POST"],
      steps: ["Check that every hostname has a certificate.", "Switch the redirect on."],
      alternatives: ["Redirect single hostnames with a rule."],
    }),
  "cf.dns.approved_records/not_approved": () =>
    recipe({
      summary: "Find out who needs this record. Then approve it or remove it.",
      affects: ["whatever uses the hostname"],
      steps: [
        "Ask the owner of the zone what the record is for.",
        "If nobody needs it, plan its deletion. That needs the owner's approval.",
        "If it is needed, add it to the security profile.",
      ],
      alternatives: ["Accept it for a limited time with an exception."],
      rollback: "Create the record again with the values of the finding's evidence.",
    }),
  "cf.dns.approved_records/*_differs": ({ resource }, profile) =>
    recipe({
      summary: "Point the record at the approved origin again.",
      affects: ["the hostname of this record"],
      steps: [
        "Find out who changed it and why. The present target may belong to somebody else.",
        "Restore the approved values.",
      ],
      alternatives: ["If the new target is right, update the security profile."],
      rollback: BACK,
      change: dnsChange(profile, resource),
    }),
  "cf.dns.approved_records/missing": ({ resource }, profile) =>
    recipe({
      summary: "Create the approved record, or take it out of the profile.",
      affects: ["the hostname of this record"],
      steps: ["Check that the origin still exists.", "Create the record."],
      alternatives: ["Remove it from the security profile if it was retired."],
      rollback: "Delete the record.",
      change: dnsChange(profile, resource),
    }),
  "cf.dns.origin_exposed/not_proxied": ({ resource }, profile) =>
    recipe({
      summary: "Send the hostname through the proxy again.",
      affects: ["the hostname of this record", "protocols other than HTTP on this hostname"],
      steps: [
        "Check that the hostname serves only HTTP and HTTPS.",
        "Switch the proxy on.",
        "Treat the origin's address as known. Restrict the origin to Cloudflare or move it.",
      ],
      alternatives: ["Connect the origin with a tunnel, so that it has no public address."],
      rollback: BACK,
      change: dnsChange(profile, resource),
    }),
  "cf.waf.required_rulesets/*": () =>
    recipe({
      summary: "Activate the required ruleset with the required action.",
      affects: [zone, "legitimate requests that the ruleset takes for attacks"],
      steps: [
        "Activate it with the action `log` and look at what it would stop.",
        "Except what is legitimate, as narrowly as possible.",
        "Set the required action.",
      ],
      alternatives: ["Start with one path or hostname."],
      rollback: BACK,
    }),
  "cf.waf.unapproved_skip/unapproved_skip": () =>
    recipe({
      summary: "Switch off the rule that lets requests skip the WAF.",
      affects: ["requests that the rule matches"],
      steps: ["Ask who added the rule and what for.", "Switch it off and keep its text."],
      alternatives: ["Limit it to one ruleset and one path, and approve that in the profile."],
      rollback: BACK,
    }),
  "cf.access.public/open_to_everyone": accessChange,
  "cf.access.identity/*": accessChange,
  "cf.access.public/*": () =>
    recipe({
      summary: "Put the application behind Access again.",
      affects: ["everybody who uses the application"],
      steps: [
        "Until this is done, treat the application as public.",
        "Create or enable the Access application with the approved policies.",
        "Check without a login that it refuses.",
      ],
      alternatives: ["Take the application offline until it is protected."],
      rollback: "Disable the application again. It is public then.",
    }),
  "cf.api.schema/schema_not_enforced": () =>
    recipe({
      summary: "Let schema validation act on requests that do not fit.",
      affects: ["clients that send requests outside the schema"],
      steps: ["Look at what is logged now and correct the schema.", "Set the required action."],
      alternatives: ["Log for a limited time with an exception."],
      rollback: BACK,
    }),
  "cf.api.schema/*": () =>
    recipe({
      by: "repository",
      summary: "Describe the endpoint in the API's schema and upload it.",
      affects: ["clients of this endpoint"],
      steps: [
        "Write the schema of the endpoint in the repository and review it.",
        "Upload it with the action `log`.",
        "Set the required action.",
      ],
      alternatives: ["Validate the requests in the Worker."],
      rollback: "Set the action to `none`.",
    }),
  "cf.r2.public_bucket/public_address": () =>
    recipe({
      summary: "Switch the bucket's public r2.dev address off.",
      affects: ["whoever links to objects at the r2.dev address"],
      steps: [
        "Search the applications for links to that address.",
        "Switch it off.",
        "Decide whether objects that were public must be treated as disclosed.",
      ],
      alternatives: ["Serve public objects from an approved custom domain."],
      rollback: BACK,
      change: { changeKind: "r2.public_access", desiredSpec: { enabled: false } },
    }),
  "cf.r2.custom_domain/*_not_approved": () =>
    recipe({
      summary: "Disconnect the domain from the bucket.",
      affects: ["whoever uses objects at that domain"],
      steps: ["Ask who connected the domain.", "Switch it off."],
      alternatives: ["Approve it in the profile and put Access or WAF in front."],
      rollback: BACK,
    }),
  "cf.r2.custom_domain/*_min_tls": () =>
    recipe({
      summary: "Raise the oldest TLS version of the bucket's domain.",
      affects: ["clients that support only older versions"],
      steps: ["Change the version."],
      alternatives: [],
      rollback: BACK,
    }),
  "cf.worker.dev_url/dev_url_enabled": () =>
    recipe({
      by: "repository",
      summary: "Switch the workers.dev address off in the Worker's configuration.",
      affects: ["whoever calls the Worker at that address"],
      steps: ["Set `workers_dev` to false in the repository.", "Release the Worker."],
      alternatives: ["Protect the address with Access."],
      rollback: "Release the previous configuration.",
    }),
  "cf.worker.secret_in_config/*": () =>
    recipe({
      summary: "Replace the value and store the new one as a secret.",
      affects: ["the Worker", "every service that accepts the old value"],
      steps: [
        "Make a new value where the old one was issued. The old one counts as disclosed.",
        "Store the new value as a secret, by hand. No tool here takes a secret.",
        "Remove the plain binding in the repository and release the Worker.",
        "Revoke the old value.",
      ],
      alternatives: [],
      rollback: "Do not go back to the old value. Fix the new one.",
    }),
  "cf.worker.isolation/*": workerRelease,
  "cf.worker.approved_bindings/*": workerRelease,
  "cf.deps.known_advisory/*": ({ actual }) =>
    recipe({
      by: "repository",
      summary: `Update ${String(actual["package"] ?? "the package")} to a version outside the advisory.`,
      affects: ["every Worker built from this lockfile"],
      steps: [
        "Read the advisory and check whether the affected code is used.",
        "Update the package and the lockfile in a reviewed pull request.",
        "Release the Worker from that commit.",
      ],
      alternatives: ["Remove the package.", "Accept it for a limited time if the code never runs."],
      rollback: "Release the previous version.",
    }),
};

function accessChange(): Recipe {
  // A snapshot has kinds of identity only. Which group is right is a person's decision.
  return recipe({
    summary: "Limit the policy to the approved kinds of identity.",
    affects: ["everybody whom the policy lets in now"],
    steps: [
      "List who must keep access and put them into the approved group.",
      "Plan the change of the policy with the reviewed names of the groups.",
      "Check with one approved and one other account.",
      "End the sessions that the old policy allowed.",
    ],
    alternatives: ["Accept it for a limited time with an exception."],
    rollback: BACK,
  });
}

function workerRelease(): Recipe {
  return recipe({
    by: "repository",
    summary: "Correct the Worker's bindings in the repository and release it.",
    affects: ["the Worker", "data that it wrote to the wrong place"],
    steps: [
      "Find out what the Worker read or wrote through the binding.",
      "Correct the configuration in a reviewed pull request.",
      "Release the Worker from that commit.",
    ],
    alternatives: ["If the binding is right, add it to the security profile."],
    rollback: "Roll back to the previous version. Data is not rolled back.",
  });
}

const matches = (pattern: string, name: string) => {
  const [start = "", end] = pattern.split("*");
  return end === undefined
    ? name === pattern
    : name.length >= start.length + end.length && name.startsWith(start) && name.endsWith(end);
};

/** The first recipe that fits. Null means that there is none, which is not "nothing to do". */
export function recipeFor(observed: Observed, profile: SecurityProfile): Recipe | null {
  const name = `${observed.rule.id}/${observed.condition}`;
  const found = Object.entries(RECIPES).find(([pattern]) => matches(pattern, name));
  return found === undefined ? null : found[1](observed, profile);
}
