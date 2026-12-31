"""Inert Python source extraction for repo-graph. Input and output are bounded JSON."""

import ast
import json
import sys


def extract(source):
    try:
        tree = ast.parse(source, feature_version=(3, 11))
    except (SyntaxError, ValueError, RecursionError, MemoryError) as error:
        line = min(source.count("\n") + 1, max(1, getattr(error, "lineno", 1) or 1))
        return [
            {
                "kind": "parse_error",
                "name": "python",
                "start": line,
                "end": line,
                "scope": None,
                "data": {"message": "python_syntax", "count": 1},
            }
        ]
    facts = []
    stack = [(tree, (), False)]
    visited = 0

    def add(fact_kind, name, node, scope, conditional=False, **data):
        if len(facts) >= 5000 or len(name) > 512:
            return
        facts.append(
            {
                "kind": fact_kind,
                "name": name,
                "start": node.lineno,
                "end": node.end_lineno,
                "scope": ".".join(scope) or None,
                "data": {
                    "language": "python",
                    "dialect": "python-3.11",
                    "conditional": conditional,
                    **data,
                },
            }
        )

    while stack:
        node, scope, conditional = stack.pop()
        visited += 1
        if visited > 100_000:
            return [
                {
                    "kind": "parse_error",
                    "name": "python",
                    "start": 1,
                    "end": 1,
                    "scope": None,
                    "data": {"message": "python_node_budget", "count": 1},
                }
            ]
        child_scope = scope
        if isinstance(node, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            child_scope = (*scope, node.name)
            kind = (
                "class"
                if isinstance(node, ast.ClassDef)
                else "async-function"
                if isinstance(node, ast.AsyncFunctionDef)
                else "function"
            )
            add(
                "symbol",
                ".".join(child_scope),
                node,
                scope,
                conditional,
                kind=kind,
                shortName=node.name,
                decorated=bool(node.decorator_list),
            )
        elif isinstance(node, ast.Import):
            for alias in node.names:
                add(
                    "import",
                    alias.name,
                    node,
                    scope,
                    conditional,
                    module=alias.name,
                    aliases=[alias.asname or alias.name.split(".")[0]],
                    level=0,
                )
        elif isinstance(node, ast.ImportFrom):
            module = "." * node.level + (node.module or "")
            add(
                "import",
                module,
                node,
                scope,
                conditional,
                module=node.module or "",
                aliases=[alias.asname or alias.name for alias in node.names],
                names=[alias.name for alias in node.names],
                level=node.level,
            )
        elif isinstance(node, ast.Call) and (
            isinstance(node.func, ast.Name)
            and node.func.id == "__import__"
            or isinstance(node.func, ast.Attribute)
            and node.func.attr == "import_module"
        ):
            add(
                "native_unresolved",
                "dynamic-import",
                node,
                scope,
                conditional,
                reason="dynamic-import",
            )
        branch = isinstance(node, (ast.If, ast.Try, ast.Match, ast.For, ast.While))
        stack.extend(
            (child, child_scope, conditional or branch)
            for child in reversed(list(ast.iter_child_nodes(node)))
        )
    return facts


def main():
    wire = sys.stdin.buffer.read(12_000_001)
    if len(wire) > 12_000_000:
        raise ValueError("input_limit")
    sources = json.loads(wire)
    if (
        type(sources) is not list
        or len(sources) > 24
        or any(
            type(source) is not str or len(source.encode()) > 400_000
            for source in sources
        )
    ):
        raise ValueError("invalid_extractor_request")
    print(
        json.dumps(
            [extract(source) for source in sources],
            ensure_ascii=True,
            separators=(",", ":"),
        )
    )


if __name__ == "__main__":
    main()
