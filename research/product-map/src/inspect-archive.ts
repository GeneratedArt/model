/** Rebuild a source-only architecture map from an explicitly pinned GitHub selection. */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { GraphStore, importArchive } from "../../../packages/repo-graph/src/index.ts";
import { architecture } from "./architecture.ts";

const { values } = parseArgs({
  options: {
    archive: { type: "string" },
    repository: { type: "string" },
    "repository-id": { type: "string" },
    revision: { type: "string" },
    namespace: { type: "string" },
  },
});
if (
  !values.archive ||
  !values.repository ||
  !values["repository-id"] ||
  !values.revision ||
  !values.namespace
) {
  throw new Error("archive, repository, repository-id, revision and namespace are required");
}
const store = new GraphStore(":memory:");
try {
  const repositoryId = Number(values["repository-id"]);
  const project = {
    repositoryId,
    repository: values.repository,
    namespace: values.namespace,
    classification: "public" as const,
  };
  const input: unknown = JSON.parse(readFileSync(values.archive, "utf8"));
  const snapshot = importArchive(input, {
    id: repositoryId,
    repository: project.repository,
    revision: values.revision,
  });
  store.indexProject(project, snapshot);
  console.log(JSON.stringify(architecture(store, project, snapshot.revision), null, 2));
} finally {
  store.close();
}
