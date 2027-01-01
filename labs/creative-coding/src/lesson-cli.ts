import { compileProject, TARGETS } from "../../../packages/creative-compiler/src/compiler.ts";
import { describeStudy } from "./lesson.ts";
import { STUDIES, studyProgram } from "./studies.ts";

const [id, mode, ...extra] = process.argv.slice(2);
const study = STUDIES.find((item) => item.id === id);
if (study === undefined || extra.length || (mode !== undefined && mode !== "--source")) {
  console.error("usage: node labs/creative-coding/src/lesson-cli.ts <study> [--source]");
  process.exitCode = 2;
} else if (mode === "--source") {
  const project = compileProject(studyProgram(study), {
    target: "canvas",
    revision: TARGETS.canvas,
  });
  if (project.status !== "compiled") throw new Error(project.reason);
  console.log(
    JSON.stringify(
      { project: project.digest, files: project.files, spans: project.spans },
      null,
      2,
    ),
  );
} else {
  console.log(JSON.stringify(describeStudy(study), null, 2));
}
