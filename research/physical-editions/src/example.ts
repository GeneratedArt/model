// node research/physical-editions/src/example.ts
// One synthetic print and one synthetic installation. Nothing is ordered, issued or displayed.
import { sha256 } from "@generatedart/contracts";
import { decidePilot } from "./decide.ts";
import { decideDisplay } from "./exhibit.ts";
import { checkPrint, type Master, masterDigest } from "./print.ts";
import { Registry } from "./registry.ts";
import { type Grant, permission, type Route } from "./rights.ts";
import { verify } from "./verify.ts";

const now = new Date("2026-06-01T00:00:00.000Z");
const crop = { x: 0, y: 0, width: 3000, height: 3000 };
const master: Master = {
  imageDigest: sha256("synthetic master"),
  widthPx: 3000,
  heightPx: 3000,
  iccProfile: { name: "synthetic profile", digest: sha256("synthetic profile") },
  crop,
};
const grant = (route: Route): Grant => ({
  id: `grant-${route}`,
  route,
  masterDigest: masterDigest(master),
  from: "2026-01-01T00:00:00.000Z",
  until: "2027-01-01T00:00:00.000Z",
  revokedAt: null,
  evidence: sha256(`synthetic ${route} permission`),
});
const registry = new Registry();
const certificate = registry.issue(
  { workId: "work-1", masterDigest: masterDigest(master), editionNumber: 1, editionSize: 10 },
  [grant("print")],
  now,
);
console.log(
  JSON.stringify(
    {
      evidenceClass: "synthetic",
      print: checkPrint(master, {
        widthIn: 10,
        heightIn: 10,
        minDpi: 300,
        iccProfileDigest: master.iccProfile.digest,
        crop,
      }),
      publicView: registry.publicView(certificate.locator),
      copiedLocator: verify(registry, certificate.locator, [], []),
      offlineInstallation: decideDisplay(
        {
          masterDigest: masterDigest(master),
          opensAt: "2026-05-01T00:00:00.000Z",
          closesAt: "2026-07-01T00:00:00.000Z",
          maxOfflineMs: 86_400_000,
        },
        null,
        { grants: [grant("exhibition")], checkedAt: "2026-05-30T00:00:00.000Z" },
        now,
      ),
      // What is really known today: nothing.
      pilots: (["print", "exhibition"] as const).map((route) =>
        decidePilot({
          route,
          masterDigest: masterDigest(master),
          permission: permission([], route, masterDigest(master), now),
          artistApproved: null,
          demand: null,
          economics: null,
          sampleAccepted: null,
          privacyReviewed: null,
        }),
      ),
    },
    null,
    2,
  ),
);
