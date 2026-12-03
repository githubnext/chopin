# `@chopin/diagrams`

Declarative diagram renderer for Chopin documents, derived from SeeCode. `renderDiagram(input)` validates a JSON specification and returns either a deterministic SVG fragment with geometry/motion metadata or structured errors—performing no file I/O, network requests, or DOM mutation. `@chopin/diagrams/react` wraps the output for browser viewing.

```ts
import { renderDiagram } from "@chopin/diagrams";

const result = renderDiagram({
	type: "architecture",
	nodes: [
		{ id: "web", label: "Web", row: 0, col: 0 },
		{ id: "api", label: "API", row: 0, col: 1 },
	],
	edges: [["web", "api"]],
});
```

For a browser view, import `Diagram` from `@chopin/diagrams/react` and the scoped
`@chopin/diagrams/styles.css`, then render `<Diagram spec={spec} />`. Each instance owns its
inspection, focus, animation, and SVG resource IDs. The viewer is intended for client rendering;
server-rendered hydration needs a separately verified ID strategy.

Run the development gallery with `CHOPIN_DEV_WEB_PORT=5173 bun run --cwd apps/web dev` and open
`http://127.0.0.1:5173/diagram-gallery`. Its document specimen uses a local slot in the static
document viewer. Real saved documents use a `seecode` code fence containing one JSON spec:

````md
The browser sends a request to the API.

```seecode
{"type":"architecture","nodes":[{"id":"web","label":"Browser","row":0,"col":0},{"id":"api","label":"API","row":0,"col":1}],"edges":[["web","api"]]}
```
````

The fence is collaborative source text. The editor shows a derived viewer beside it and keeps
inspection and playback state local to each reader. A diagram plays its entrance when it mounts;
one that mounts more than a screen from the reader, which the editor says through `near`, opens on
its last step instead, as under reduced motion. Source is capped at 64 KiB before parsing;
`renderDiagram` validates the spec. An incomplete human edit shows an error without hiding its
source. Planner edits that introduce invalid specs fail before changing the document.

The development gallery uses `@chopin/diagrams/fixtures` for the 42 upstream examples.
The upstream `loop-terminal` alias is accepted as a loop variant; its `skin: "terminal"` hint
does not change the module's Chopin colour and font styling. Other legacy skin hints are also
presentational no-ops.
See [PROVENANCE.md](PROVENANCE.md) and [LICENSE](LICENSE) for the copied source and licence.
