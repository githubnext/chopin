# Chopin product context

<!-- impeccable:product-schema 1 -->

This file records Chopin's durable product context for designers, contributors, and design-audit tooling. For visual tokens and interface copy rules, see [DESIGN.md](DESIGN.md); for system architecture, see [Architecture](../../docs/architecture.md).

## Platform

web

## Users

Developers, designers, and product owners who co-author plans in real time before handing implementation work to coding agents.

## Product Purpose

Help a team research options, make decisions together, and reach clear agreement in a shared plan that guides implementation.

## Positioning

Chopin combines a live, repository-connected document with team conversation, attributed decisions, and a hosted Planner that reads the repository and co-authors the document. People remain responsible for the decisions.

## Operating Context

Chopin operates in these collaborative workflows:

- A team selects a GitHub repository and works together in one channel containing a document, Chat, and Decisions.
- The interface labels the document view **Document**; **plan** survives in the **Build plan** action and in implementation names. The underlying document model also represents specifications, Requests for Comments (RFCs), proposals, and decision records.
- People can ask the Planner to investigate repository context and propose document changes. A `/research` request publishes a completed child document with its own collaboration context.
- A separate coding agent can connect through Model Context Protocol (MCP) for document work and the experimental implementation handoff.

## Capabilities and Constraints

Product design and interface changes must respect these boundaries:

- The document is collaborative rich text stored as restricted, readable MDX. People and the Planner edit the same artifact.
- Decisions retain attributed answers and accepted comments separately from document prose, so later edits don't silently change what the team agreed.
- Under the default `copilot-sdk` harness, the Planner has bounded, repository-fixed read access and can't edit a checkout, write to GitHub, or implement code; under `remote`, it runs inside an isolated sandbox on a pool runner, and under `atomic`, it runs in-process with direct file-writing tools blocked.
- Browser access depends on GitHub sign-in, instance admission, a matching GitHub App installation, and repository permissions.
- Chopin is experimental research software; the implementation handoff is not a complete production workflow.
- Use **document** for the authored artifact, **Planner** for the hosted agent, and **coding agent** for an external MCP client. Use **plan** for the planning workflow or a literal interface label.

## Evidence on Hand

The following references anchor this context:

- [Repository README](../../README.md) describes the product, workflows, and limits.
- [Architecture](../../docs/architecture.md) defines document and channel boundaries and product terminology.
- The development-only design audit at `src/design-audit/` contains live specimens of the interface.

## Product Principles

Every interface and workflow decision follows four principles:

- Keep shared decisions attributable and distinct from editable prose.
- Let people and the Planner work in the same durable document, with people owning the decisions.
- Ground research and proposed changes in the selected repository.
- Make the path from collaborative agreement to agent handoff clear without implying that experimental steps are complete.
