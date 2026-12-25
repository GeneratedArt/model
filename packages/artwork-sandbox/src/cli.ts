import { probeSandbox } from "./sandbox.ts";

/** `node src/cli.ts` prints what this host can isolate. Exit 3 means blocked. */
const capability = await probeSandbox();
console.log(JSON.stringify(capability, null, 2));
if (capability.fixtures !== "AVAILABLE") process.exitCode = 3;
