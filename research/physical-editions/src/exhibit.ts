import { timestamp } from "@generatedart/evaluation-protocol";
import { type Grant, permission } from "./rights.ts";

export interface Installation {
  masterDigest: string;
  opensAt: string;
  closesAt: string;
  /** How long the display may run without reaching the source of permissions. */
  maxOfflineMs: number;
}

export interface Snapshot {
  grants: Grant[];
  checkedAt: string;
}

export interface Display {
  show: "artwork" | "notice";
  reason: string;
  /** The display says how old its information is. It never presents a cached state as current. */
  permissionCheckedAt: string | null;
  online: boolean;
}

/** Decides what a screen shows. `latest` is null when the network is down. */
export function decideDisplay(
  place: Installation,
  latest: Snapshot | null,
  cached: Snapshot | null,
  now: Date,
): Display {
  const online = latest !== null;
  const source = latest ?? cached;
  const show = (what: Display["show"], reason: string): Display => ({
    show: what,
    reason,
    permissionCheckedAt: source?.checkedAt ?? null,
    online,
  });
  const at = now.toISOString();
  timestamp.check(place.opensAt, "/opensAt");
  timestamp.check(place.closesAt, "/closesAt");
  if (at < place.opensAt || at >= place.closesAt)
    return show("notice", "outside_exhibition_window");
  if (source === null) return show("notice", "permission_never_checked");
  const age = now.getTime() - Date.parse(source.checkedAt);
  // A clock that went backwards, or a time nobody can read, must not extend the offline period.
  if (!(age >= 0)) return show("notice", "clock_not_trusted");
  if (!online && !(age <= place.maxOfflineMs)) return show("notice", "offline_too_long");
  const allowed = permission(source.grants, "exhibition", place.masterDigest, now);
  if (!allowed.allowed) return show("notice", `permission_${allowed.reason}`);
  return show("artwork", online ? "permitted" : "permitted_when_last_checked");
}
