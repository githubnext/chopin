# `@chopin/diagrams`

This reference documents `@chopin/diagrams`, Chopin's declarative diagram renderer derived from SeeCode. It is for contributors integrating diagram rendering or maintaining the diagram gallery and Playwright suite. For upstream source provenance and licensing, see [PROVENANCE.md](PROVENANCE.md) and [LICENSE](LICENSE).

`renderDiagram(input)` validates a JSON specification and returns either a deterministic SVG fragment with geometry and motion metadata or structured errors. It performs no file I/O, network requests, or DOM mutation. `@chopin/diagrams/react` wraps the output for browser viewing.

## Render a diagram programmatically

Call `renderDiagram` with a typed diagram specification:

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

For a browser view, import `Diagram` from `@chopin/diagrams/react` and the scoped `@chopin/diagrams/styles.css`, then render `<Diagram spec={spec} />`. Each instance owns its inspection, focus, animation, and SVG resource IDs. The viewer targets client rendering; server-rendered hydration requires a separately verified ID strategy.

## Embed diagrams in Chopin documents

In saved Chopin documents, wrap one JSON specification inside a `seecode` code fence:

````md
The browser sends a request to the API.

```seecode
{"type":"architecture","nodes":[{"id":"web","label":"Browser","row":0,"col":0},{"id":"api","label":"API","row":0,"col":1}],"edges":[["web","api"]]}
```
````

The fence is collaborative source text. The editor shows a derived viewer beside it and keeps inspection and playback state local to each reader. A diagram plays its entrance when it mounts; one that mounts more than a screen from the reader (indicated by the editor through `near`) opens on its last step instead, matching reduced motion. Source text is capped at 64 KiB (`MAX_DIAGRAM_SOURCE_BYTES`) before parsing, and `renderDiagram` validates the specification. An incomplete human edit shows an error without hiding its source; Planner edits that introduce invalid specifications fail before changing the document.

## Compatibility notes

`@chopin/diagrams/fixtures` exports 42 upstream examples used by the development gallery. The upstream `loop-terminal` alias is accepted as a `loop` variant; its `skin: "terminal"` hint doesn't change the module's Chopin color and font styling. Other legacy skin hints are also presentational no-ops.

## Run the development gallery and tests

To inspect all 42 fixtures in a local browser:

1. Start the web dev server on port `5173`:

   ```bash
   CHOPIN_DEV_WEB_PORT=5173 bun run --cwd apps/web dev
   ```

2. Open `http://127.0.0.1:5173/diagram-gallery` in your browser. Its document specimen uses a local slot in the static document viewer.

To run the diagram unit tests and Playwright gallery suite, run:

```bash
bun test packages/diagrams
bun run diagrams:test
```
