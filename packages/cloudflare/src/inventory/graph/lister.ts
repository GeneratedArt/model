import type { ResourceKind, ResourceRef } from "../../index.ts";
import {
  accountRef,
  ALIAS,
  defineTool,
  LIST_PROPERTIES,
  listGranted,
  type ListInput,
  type ListSpec,
  refOf,
  type Session,
  type Tool,
} from "./adapter.ts";
import { dig, type Field, listOf, optional, reference, rows, type Shape, shape } from "./fields.ts";

type Summary<F> = Shape<F> & { ref: ResourceRef; [link: string]: unknown };

/** A tool that lists the granted resources of one kind in one account. */
export function lister<F extends Record<string, Field<unknown>>>(options: {
  name: string;
  description: string;
  operationId: string;
  kind: ResourceKind;
  /** Where an item has the ID that the grant knows. */
  idPath: string;
  fields: F;
  /** Fields that name another resource. They are null when that one is not granted. */
  links?: Record<string, { kind: ResourceKind; path: string }>;
}): {
  tool: Tool<ListInput & { accountAlias: string }, Summary<F>[]>;
  spec: (session: Session, scopeAlias: string) => ListSpec<Summary<F>>;
  summary: Field<Summary<F>>;
} {
  const { kind, fields, operationId, links = {} } = options;
  const linkFields = Object.fromEntries(
    Object.keys(links).map((name) => [name, optional(reference)]),
  );
  const summary = shape({
    ref: reference,
    ...fields,
    ...linkFields,
  }) as unknown as Field<Summary<F>>;
  const spec = (session: Session, scopeAlias: string): ListSpec<Summary<F>> => ({
    operationId,
    target: accountRef(session.context, scopeAlias),
    kind,
    scopeAlias,
    rows,
    match: (item) => refOf(session, kind, scopeAlias, dig(item, options.idPath)),
    read: (item, ref) => ({
      ...shape(fields).read(item),
      ...Object.fromEntries(
        Object.entries(links).map(([name, link]) => [
          name,
          refOf(session, link.kind, scopeAlias, dig(item, link.path)),
        ]),
      ),
      ref,
    }),
  });
  const tool = defineTool<ListInput & { accountAlias: string }, Summary<F>[]>({
    name: options.name,
    description: options.description,
    operations: [operationId],
    properties: { accountAlias: ALIAS, ...LIST_PROPERTIES },
    required: ["accountAlias"],
    output: listOf(summary),
    run: (session, { accountAlias, ...asked }) =>
      listGranted(session, spec(session, accountAlias), asked),
  });
  return { tool, spec, summary };
}
