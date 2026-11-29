# Implement an approved Chopin graph

Implement the approved Chopin task graph at:

`<CANONICAL_CHOPIN_DOCUMENT_URL>`

Follow the connected Chopin MCP server's initialization instructions and tool descriptions together
with the installed `implementing-chopin-plans` skill. Start by calling `read_implementation` on the
URL above, verify that the local checkout matches the repository and base commit before calling
`start_implementation`, execute ready tasks in dependency order (one PR per code-changing task, or
`noChange` with evidence when no edit is needed), and finish with whole-graph verification via
`report_verification`.
