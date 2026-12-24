import { geometryTasks } from "./tasks-geometry.ts";
import { randomTasks } from "./tasks-random.ts";
import { systemTasks } from "./tasks-systems.ts";

export const tasks = [...randomTasks, ...systemTasks, ...geometryTasks];
export * from "./evaluate.ts";
export * from "./task.ts";
