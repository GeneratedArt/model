import parser from "@solidity-parser/parser";
import type { FactSink } from "./facts.ts";

interface Loc {
  start: { line: number };
  end: { line: number };
}
type AstNode = Record<string, unknown> & { type: string; loc?: Loc };

function isNode(value: unknown): value is AstNode {
  return typeof value === "object" && value !== null && typeof (value as AstNode).type === "string";
}

function children(node: AstNode): AstNode[] {
  const out: AstNode[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === "loc") continue;
    if (Array.isArray(value)) out.push(...value.filter(isNode));
    else if (isNode(value)) out.push(value);
  }
  return out;
}

function str(node: AstNode, key: string): string {
  const value = node[key];
  return typeof value === "string" ? value : "";
}

function nodes(node: AstNode, key: string): AstNode[] {
  const value = node[key];
  return Array.isArray(value) ? value.filter(isNode) : [];
}

function typeName(node: unknown): string {
  if (!isNode(node)) return "";
  if (node.type === "ElementaryTypeName") return str(node, "name");
  if (node.type === "UserDefinedTypeName") return str(node, "namePath");
  if (node.type === "ArrayTypeName") return `${typeName(node["baseTypeName"])}[]`;
  return node.type;
}

export function extractSolidity(path: string, source: string, sink: FactSink): void {
  let ast: AstNode;
  try {
    ast = parser.parse(source, { loc: true, tolerant: false }) as unknown as AstNode;
  } catch (error) {
    sink.add("parse_error", path, 1, 1, null, { message: String(error).slice(0, 200), count: 1 });
    return;
  }
  const isTest = path.endsWith(".t.sol");
  const visit = (node: AstNode, contract: string | null, scope: string | null): void => {
    const start = node.loc?.start.line ?? 1;
    const end = node.loc?.end.line ?? start;
    switch (node.type) {
      case "ImportDirective": {
        const aliases = Array.isArray(node["symbolAliases"]) ? node["symbolAliases"] : [];
        const names = aliases.map((a) => (Array.isArray(a) ? String(a[0]) : ""));
        sink.add("import", str(node, "path"), start, end, null, { names });
        return;
      }
      case "ContractDefinition": {
        const name = str(node, "name");
        const bases = nodes(node, "baseContracts").map((b) => typeName(b["baseName"]));
        sink.add("sol_contract", name, start, end, null, {
          contractKind: str(node, "kind"),
          bases,
        });
        for (const child of nodes(node, "subNodes")) visit(child, name, name);
        return;
      }
      case "FunctionDefinition": {
        const own =
          node["isConstructor"] === true
            ? "constructor"
            : node["isReceiveEther"] === true
              ? "receive"
              : str(node, "name") || "fallback";
        const name = `${contract ?? ""}.${own}`;
        const parameters = nodes(node, "parameters").map((p) => typeName(p["typeName"]));
        const modifiers = nodes(node, "modifiers").map((m) => str(m, "name"));
        sink.add("sol_function", name, start, end, contract, {
          contract: contract ?? "",
          own,
          parameters,
          modifiers,
          visibility: str(node, "visibility"),
          mutability: str(node, "stateMutability"),
        });
        if (isTest && /^(test|invariant|testFuzz)/.test(own))
          sink.add("sol_test", name, start, end, contract);
        for (const child of children(node)) visit(child, contract, name);
        return;
      }
      case "ModifierDefinition":
        sink.add("sol_modifier", `${contract ?? ""}.${str(node, "name")}`, start, end, contract);
        break;
      case "EventDefinition": {
        const parameters = nodes(node, "parameters").map((p) =>
          p["isIndexed"] === true ? `${typeName(p["typeName"])} indexed` : typeName(p["typeName"]),
        );
        sink.add("sol_event", str(node, "name"), start, end, contract, {
          contract: contract ?? "",
          parameters,
        });
        return;
      }
      case "CustomErrorDefinition":
        sink.add("sol_error", str(node, "name"), start, end, contract, {
          contract: contract ?? "",
        });
        return;
      case "EmitStatement": {
        const call = node["eventCall"];
        if (isNode(call) && isNode(call["expression"])) {
          sink.add("sol_emit", str(call["expression"], "name"), start, end, scope, {
            contract: contract ?? "",
          });
        }
        break;
      }
      case "MemberAccess": {
        const object = node["expression"];
        sink.add("sol_call", str(node, "memberName"), start, end, scope, {
          on: isNode(object) ? str(object, "name") || str(object, "memberName") : "",
        });
        break;
      }
      case "FunctionCall": {
        const target = node["expression"];
        if (isNode(target) && target.type === "Identifier") {
          sink.add("sol_call", str(target, "name"), start, end, scope, { on: "" });
        }
        break;
      }
      case "NewExpression":
        sink.add("sol_call", typeName(node["typeName"]), start, end, scope, { on: "new" });
        break;
    }
    for (const child of children(node)) visit(child, contract, scope);
  };
  visit(ast, null, null);
}
