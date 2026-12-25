import { loadPolicy } from "./policy.ts";

/** Prints the permission matrix that README.md embeds. */
export function renderMatrix(): string {
  const { policy, digest } = loadPolicy();
  const principals = Object.keys(policy.principals);
  const rows = Object.keys(policy.tools).map((tool) => {
    const cells = principals.map((name) => {
      const rule = policy.principals[name]?.allow.find((r) => r.tools.includes(tool));
      if (!rule) return "—";
      return rule.requires ? `if ${rule.requires.join(" + ")}` : "yes";
    });
    return `| \`${tool}\` | ${cells.join(" | ")} |`;
  });
  return [
    `Policy \`${policy.version}\`, digest \`${digest}\`. A dash means denied.`,
    "",
    `| Tool | ${principals.join(" | ")} |`,
    `|---|${principals.map(() => "---").join("|")}|`,
    ...rows,
    `| ${policy.neverGranted.join(", ")} | ${principals.map(() => "never").join(" | ")} |`,
  ].join("\n");
}

if (process.argv[1]?.endsWith("/security/policy/src/cli.ts")) {
  if (process.argv[2] === "matrix") console.log(renderMatrix());
  else {
    console.error("usage: node src/cli.ts matrix");
    process.exitCode = 2;
  }
}
