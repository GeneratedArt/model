// node research/artist-tools/src/cli.ts tasks                 what exists, without any answer
// node research/artist-tools/src/cli.ts view <task> <arm> <dir>  exactly what one arm receives
// node research/artist-tools/src/cli.ts status                the study as it stands today
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ARMS, preregistrationDigest } from "./preregistration.ts";
import { analyse } from "./study.ts";
import { loadTasks, participantView } from "./tasks.ts";

const [command, id, armName, directory] = process.argv.slice(2);
const arm = ARMS.find((a) => a === armName);
const task = loadTasks().tasks.find((t) => t.id === id);
if (command === "tasks") {
  const { digest, tasks } = loadTasks();
  console.log(JSON.stringify({ digest, preregistrationDigest, tasks: tasks.length }, null, 2));
} else if (command === "view" && task && arm && directory) {
  const { frames, ...rest } = participantView(task, arm);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "task.json"), JSON.stringify(rest, null, 2));
  frames?.forEach((f) => {
    writeFileSync(join(directory, `frame-${f.atMs}ms.png`), f.png);
  });
} else if (command === "status") {
  console.log(JSON.stringify(analyse([], []), null, 2));
} else {
  console.error("usage: cli.ts tasks | view <task> <arm> <directory> | status");
  process.exitCode = 2;
}
