# Decisions for agent access

Adds to [the architecture](../../../docs/architecture.md), which covers the choice of TypeScript and direct REST.

## One core, one process per project

All projects use the same package. Each runs its own server process, whose project, principal and environment are fixed at launch. One shared server for nine projects would need to tell them apart on every call, and one mistake would mix them. The cost is up to nine small processes.

## Local standard input and output

No open port, no session to steal and no public address. The client starts the process, so the operating system user is the boundary. Any program of that user can start it too, which is why the grant and not the launch decides what is allowed. HTTP is studied in [#98](https://github.com/GeneratedArt/model/issues/98).

## The tool list is data

A tool is a reviewed descriptor. The server, the local agent and this reference all read the same one. Being documented turns nothing on: that needs the manifest, an adapter and a grant.

## Python and Rust

Not now. A program in another language can start the server and speak MCP, and gets the same checks. A second implementation of policy, receipts and approvals would have to be reviewed twice and would drift. If one is ever needed, it should be an adapter behind `HttpPort` or `ModelAdapter`, not a second connector.

## Wrangler

Wrangler stays the tool for building and local development. The connector neither starts it nor reads its configuration or login, because it uses whatever credential it finds and runs the project's own code. Builds belong to [#77](https://github.com/GeneratedArt/model/issues/77). A connector change to a Worker that Wrangler also deploys would be drift, so the repository stays the source of what is deployed.

## Terraform and Pulumi

Plans only, and read-only ([#106](https://github.com/GeneratedArt/model/issues/106)). A plan from either can be evidence for a change. `apply` and `up` are never started from here. State files can hold secrets, so they are not read by an agent. A resource belongs to one tool: if Terraform or Pulumi manages it, the connector proposes a change to that code and not to the resource.
