import {
	ResearchCard,
	ResearchComposer,
	ResearchDraftShell,
	TableActionToolbarView,
} from "@chopin/editor";
import { StaticPlanEditor } from "@chopin/editor/static";

import { diagramSpecimenDocument } from "./diagram-specimens";
import { AuditPlate, StateLabel } from "./frame";

import type { TableDescription } from "@chopin/editor";
import type { Research } from "@chopin/protocol";

export let callouts = [
	'<Callout id="01K0N4W3B7P27CBAEC7A8C8WEA" type="note" title="Note">',
	"",
	"A neutral detail that supports the surrounding prose.",
	"",
	"</Callout>",
	"",
	'<Callout id="01K0N4W3B7P27CBAEC7A8C8WEB" type="tip" title="Tip">',
	"",
	"A useful shortcut or recommended next step.",
	"",
	"</Callout>",
	"",
	'<Callout id="01K0N4W3B7P27CBAEC7A8C8WEE" type="important" title="Important">',
	"",
	"A key detail that deserves extra emphasis.",
	"",
	"</Callout>",
	"",
	'<Callout id="01K0N4W3B7P27CBAEC7A8C8WEC" type="warning" title="Warning">',
	"",
	"A condition that needs attention before continuing.",
	"",
	"</Callout>",
	"",
	'<Callout id="01K0N4W3B7P27CBAEC7A8C8WED" type="danger" title="Danger">',
	"",
	"An action with serious or irreversible consequences.",
	"",
	"</Callout>",
].join("\n") + "\n";

let code = [
	"```",
	"Plain text keeps its authored appearance.",
	"```",
	"",
	'```typescript title="tokens.ts"',
	"export const spacing = { compact: 8, comfortable: 12 };",
	"```",
	"",
	"```sh nowrap",
	"bun run design:browser --update-snapshots --project narrow",
	"```",
	"",
	"```css collapsed",
	".button { padding-inline: var(--space-3); }",
	"```",
].join("\n") + "\n";

let diff = [
	"```diff",
	"--- a/button.css",
	"+++ b/button.css",
	"@@ -1 +1 @@",
	"-padding-inline: 8px;",
	"+padding-inline: 12px;",
	"```",
	"",
	"```diff",
	"This is temporarily invalid patch content.",
	"```",
].join("\n") + "\n";

let diagram = [
	"```mermaid",
	"flowchart LR",
	"  Tokens --> Controls",
	"  Controls --> Surfaces",
	"  Surfaces --> Documents",
	"```",
	"",
	"```mermaid",
	"this is not a valid diagram",
	"```",
].join("\n") + "\n";

let formula = [
	"Inline spacing can be described as $s_n = 4n$ pixels.",
	"",
	"$$",
	"c = \\sqrt{a^2 + b^2}",
	"$$",
].join("\n") + "\n";

let images = [
	"![Loaded image](https://avatars.githubusercontent.com/u/9919?s=160&v=4)",
	"",
	"![Unavailable image](https://invalid.example.invalid/design-audit.png)",
	"",
	"![](https://avatars.githubusercontent.com/u/9919?s=80&v=4)",
].join("\n") + "\n";

let figures = [
	"<Figure>",
	"",
	"![A loaded image](https://avatars.githubusercontent.com/u/9919?s=160&v=4)",
	"",
	"<Caption>An image's caption, with `code` and a [link](https://github.com).</Caption>",
	"",
	"</Figure>",
	"",
	"<Figure>",
	"",
	"```mermaid",
	"flowchart LR",
	"  Draft --> Review --> Saved",
	"```",
	"",
	"<Caption>A diagram's caption says what to notice in it: here, that nothing is saved until it has been reviewed, however long the review takes.</Caption>",
	"",
	"</Figure>",
	"",
	"<Figure>",
	"",
	"```ts",
	"let saved = await review(draft);",
	"```",
	"",
	"<Caption>A code listing's caption, *in emphasis*.</Caption>",
	"",
	"</Figure>",
].join("\n") + "\n";

let disclosures = [
	'<Details summary="Scenario: a viewer who publishes a page gets 403 and nothing changes">',
	"",
	"```gherkin",
	"@access",
	"Scenario: a viewer who publishes a page gets 403 and nothing changes",
	"  Given a viewer",
	"  When they publish a page",
	"  Then they get 403",
	"```",
	"",
	"</Details>",
	"",
	"<Details>",
	"",
	"A disclosure with no summary is shown as Details.",
	"",
	"</Details>",
].join("\n") + "\n";

let table = [
	"| Component | Default | Active |",
	"| :-- | :-- | :-- |",
	"| Button | Secondary | Brand |",
	"| Icon | 14px neutral | 14px brand |",
	"| Row | Page | Selected wash |",
].join("\n") + "\n";

/** The phone dock's selection: the "Button" body cell of the default table. */
let selectedTable: TableDescription = {
	align: [null, null, null],
	cells: [["h0", "h1", "h2"], ["b0", "b1", "b2"], ["i0", "i1", "i2"], ["r0", "r1", "r2"]],
	key: "audit-table",
	rows: ["header", "button", "icon", "row"],
	shape: { columns: 3, rows: 4, simple: true },
};

let timestamp = "2026-08-28T10:00:00.000Z";

function request(
	stage: Research.RequestStage,
): Research.RequestView {
	let base: Research.RequestViewBase = {
		channelId: "audit-channel",
		createdAt: timestamp,
		id: `audit-research-${stage}`,
		question: "Which interaction patterns should the design system standardize?",
		sources: [],
		updatedAt: timestamp,
	};
	if (stage === "failed") {
		return { ...base, error: "The source search timed out.", stage, state: "failed" };
	}
	if (stage === "cancelled") return { ...base, stage, state: "cancelled" };
	if (stage === "ready") {
		return {
			...base,
			child: {
				id: "audit-research-child",
				slug: "design-system-patterns",
				sourceCount: 8,
				summary: "A comparison of durable interaction patterns.",
				title: "Design system interaction patterns",
			},
			stage,
			state: "completed",
		};
	}
	return { ...base, stage, state: stage === "queued" ? "pending" : "running" };
}

function EditorPlate(
	{ description, item, source, title }: {
		description: string;
		item: string;
		source: string;
		title: string;
	},
) {
	return (
		<AuditPlate description={description} item={item} title={title}>
			<StaticPlanEditor className="design-audit-document" source={source} />
		</AuditPlate>
	);
}

function ResearchSpecimens() {
	let stages: Research.RequestStage[] = [
		"queued",
		"searching",
		"writing",
		"failed",
		"cancelled",
		"ready",
	];
	return (
		<AuditPlate
			description="The composer a writer opens at the caret and every durable request state, in the document column."
			item="research"
			title="Research"
		>
			<StaticPlanEditor
				className="design-audit-document"
				source={"Research opens at the caret and settles into a card.\n"}
			>
				<div className="plan-content design-audit-research-stack">
					<div>
						<StateLabel>Question</StateLabel>
						<ResearchDraftShell motion="is-open">
							<ResearchComposer
								onCancel={() => {}}
								onChange={() => {}}
								onEscape={() => {}}
								onSubmit={() => {}}
								question="Where does the current interface drift from its shared tokens?"
							/>
						</ResearchDraftShell>
					</div>
					{stages.map(stage => (
						<div key={stage}>
							<StateLabel>{stage}</StateLabel>
							<ResearchCard
								onCancel={() => {}}
								onOpen={() => {}}
								onRemove={() => {}}
								onRetry={() => {}}
								request={request(stage)}
							/>
						</div>
					))}
				</div>
			</StaticPlanEditor>
		</AuditPlate>
	);
}

function TableSpecimens() {
	return (
		<AuditPlate
			description="The editor table at document size, and on a phone its overflow lane and the action dock for a selected cell."
			item="table"
			title="Tables"
		>
			<div className="design-audit-table-states">
				<div>
					<StateLabel>Default</StateLabel>
					<StaticPlanEditor className="design-audit-document" source={table} />
				</div>
				<div>
					<StateLabel>Phone: overflow lane and selected cell actions</StateLabel>
					<div className="design-audit-phone-table">
						<StaticPlanEditor className="design-audit-document" source={table} />
						<div className="design-audit-phone-dock">
							<TableActionToolbarView
								act={() => {}}
								column={0}
								group="add"
								onGroup={() => {}}
								position={{ left: 8, maxHeight: 320, top: 8, width: 344 }}
								row={1}
								table={selectedTable}
							/>
						</div>
					</div>
				</div>
			</div>
		</AuditPlate>
	);
}

export function AuthoredContent() {
	return (
		<>
			<EditorPlate
				description="Note, tip, important, warning, and danger treatments from the real callout renderer."
				item="callouts"
				source={callouts}
				title="Callouts"
			/>
			<ResearchSpecimens />
			<EditorPlate
				description="Plain, named, and collapsed fences with derived syntax previews."
				item="code"
				source={code}
				title="Code blocks"
			/>
			<EditorPlate
				description="Valid patch rendering and the invalid-source fallback."
				item="diff"
				source={diff}
				title="Diff blocks"
			/>
			<EditorPlate
				description="Rendered Mermaid output beside a deliberately invalid source."
				item="diagram"
				source={diagram}
				title="Diagrams"
			/>
			<EditorPlate
				description="Every kind of Mermaid diagram the document draws, some with colours their author chose, in the page's theme."
				item="diagram-kinds"
				source={diagramSpecimenDocument}
				title="Diagram kinds"
			/>
			<EditorPlate
				description="Inline and block formulae rendered through KaTeX."
				item="formula"
				source={formula}
				title="Formulae"
			/>
			<EditorPlate
				description="Loaded, unavailable, and deliberately empty-alt image states."
				item="image"
				source={images}
				title="Images"
			/>
			<EditorPlate
				description="An image, a diagram and a code listing, each with its caption centred under it in the caption's smaller, quieter type: a short caption with code and a link, a two-line caption with balanced lines, and one in emphasis."
				item="figure"
				source={figures}
				title="Figures"
			/>
			<EditorPlate
				description="Closed disclosures: a test under its summary, and one with no summary."
				item="details"
				source={disclosures}
				title="Disclosures"
			/>
			<TableSpecimens />
		</>
	);
}
