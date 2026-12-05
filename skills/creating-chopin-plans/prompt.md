# Create a Chopin plan

Turn the settled conversation below into one initial Chopin document. Follow the installed
`creating-chopin-plans` skill and the connected Chopin MCP server's initialization instructions and
tool descriptions. Inspect the local repository for exact provenance before creating, synthesize a
concise brief, draft valid Chopin MDX, and return the canonical `/documents/...` URL and title.

<SETTLED_CONVERSATION>

...

</SETTLED_CONVERSATION>

## Revise an existing document

Use this starter instead of the creation prompt when the document already exists:

Revise `<CANONICAL_CHOPIN_DOCUMENT_URL>` to incorporate `<REQUESTED_CHANGES>`. Follow the installed
`creating-chopin-plans` skill and the connected Chopin MCP server's instructions. Read the complete
latest source (following any `next:` chunks) and revision before calling `update_document`, keep
all `Questionnaire`, `Decision`, `Research`, and `Investigation` components verbatim, and never create
a duplicate document. Reconcile any `revision-conflict` with a fresh read, and retry uncertain
responses only with identical arguments and the same idempotency key. Return the canonical URL,
title, accepted revision, and a brief summary of the changes.
