import { describe, expect, it } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { Controls } from "./controls";
import { AuthoredContent, callouts } from "./authored-content";
import { Foundations } from "./foundations";
import { InteractiveSpecimens } from "./interactive";
import { BuildBlockerAudit } from "./build-blockers";
import { AUDIT_INVENTORY } from "./inventory";
import { Surfaces } from "./surfaces";

function plate(markup: string, item: string): string {
	let start = markup.indexOf(`<section class="design-audit-plate" data-audit-item="${item}">`);
	let end = markup.indexOf("</section>", start);
	return start === -1 || end === -1 ? "" : markup.slice(start, end + "</section>".length);
}

describe("design audit specimens", () => {
	it("renders every foundation family with a visible label", () => {
		let markup = renderToStaticMarkup(createElement(Foundations));

		for (let id of ["colours", "typography", "spacing", "radii", "shadows", "icons"]) {
			expect(markup).toContain(`data-audit-item="${id}"`);
		}
		expect(markup).toContain("Panel close");
		expect(markup).not.toContain("Consolidated exact duplicate");
		expect(markup).toContain("Strong resting");
		expect(markup).toContain("--button-edge-width");
		for (
			let token of [
				"--text-2xs",
				"--text-xs",
				"--text-sm",
				"--text-base",
				"--text-lg",
				"--text-xl",
				"--text-2xl",
			]
		) {
			expect(markup).toContain(`var(${token})`);
		}
	});

	it("inventories and renders every IconLabel tone", () => {
		let item = AUDIT_INVENTORY.flatMap(group => group.items).find(
			candidate => candidate.id === "icon-label",
		);
		expect(item).toEqual({
			id: "icon-label",
			label: "Icon labels",
			source: "packages/visuals/src/ui/icon-label.tsx",
			states: ["neutral", "success", "warning", "danger"],
		});

		let markup = renderToStaticMarkup(createElement(Foundations));
		expect(markup).toContain('data-audit-item="icon-label"');
		for (let tone of ["neutral", "success", "warning", "danger"]) {
			expect(markup).toContain(`data-tone="${tone}"`);
			expect(markup).toContain(`>${tone[0]?.toUpperCase()}${tone.slice(1)}</span>`);
		}
	});

	it("inventories and renders every Badge tone", () => {
		let item = AUDIT_INVENTORY.flatMap(group => group.items).find(
			candidate => candidate.id === "badge",
		);
		expect(item).toEqual({
			id: "badge",
			label: "Badges",
			source: "packages/visuals/src/ui/badge.tsx",
			states: ["neutral", "success", "warning", "danger"],
		});

		let markup = renderToStaticMarkup(createElement(Foundations));
		let specimen = plate(markup, "badge");
		expect(specimen).toContain('data-audit-item="badge"');
		expect(specimen.match(/data-slot="badge"/g)).toHaveLength(4);
		for (let tone of ["neutral", "success", "warning", "danger"]) {
			expect(specimen).toContain(`data-tone="${tone}"`);
			expect(specimen).toContain(`>${tone[0]?.toUpperCase()}${tone.slice(1)}</span>`);
		}
	});

	it("inventories and renders representative Sparkline tones and series", () => {
		let item = AUDIT_INVENTORY.flatMap(group => group.items).find(
			candidate => candidate.id === "sparkline",
		);
		expect(item).toEqual({
			id: "sparkline",
			label: "Sparklines",
			source: "packages/visuals/src/ui/sparkline.tsx",
			states: ["neutral", "success", "warning", "danger"],
		});

		let markup = renderToStaticMarkup(createElement(Foundations));
		expect(markup).toContain('data-audit-item="sparkline"');
		for (let tone of ["neutral", "success", "warning", "danger"]) {
			expect(markup).toContain(`data-tone="${tone}"`);
		}
		expect(markup).toContain('aria-label="Neutral activity"');
		expect(markup).toContain('aria-label="Successful activity"');
		expect(markup).toContain('<path d="M 0 16 L 72 16"');
		expect(markup).toContain('<circle cx="36" cy="16" r="1.5"');
	});

	it("inventories and renders four MiniBars tones with latest-five series", () => {
		let item = AUDIT_INVENTORY.flatMap(group => group.items).find(
			candidate => candidate.id === "mini-bars",
		);
		expect(item).toEqual({
			id: "mini-bars",
			label: "Mini bars",
			source: "packages/visuals/src/ui/mini-bars.tsx",
			states: ["neutral", "success", "warning", "danger"],
		});

		let markup = renderToStaticMarkup(createElement(Foundations));
		let specimen = plate(markup, "mini-bars");
		expect(specimen).toContain('data-audit-item="mini-bars"');
		for (let tone of ["neutral", "success", "warning", "danger"]) {
			expect(specimen).toContain(`aria-label="${tone} volume"`);
			expect(specimen).toContain(`data-tone="${tone}"`);
		}
		expect(specimen.match(/data-slot="mini-bars"/g)).toHaveLength(4);
		expect(specimen.match(/<rect/g)).toHaveLength(20);
	});

	it("inventories and renders zero, in-progress, and complete ProgressBars", () => {
		let item = AUDIT_INVENTORY.flatMap(group => group.items).find(
			candidate => candidate.id === "progress-bar",
		);
		expect(item).toEqual({
			id: "progress-bar",
			label: "Progress bars",
			source: "packages/visuals/src/ui/progress-bar.tsx",
			states: ["zero", "in-progress", "complete"],
		});

		let markup = renderToStaticMarkup(createElement(Foundations));
		let specimen = plate(markup, "progress-bar");
		expect(specimen).toContain('data-audit-item="progress-bar"');
		for (
			let [label, value] of [
				["Not started", 0],
				["In progress", 62.5],
				["Complete", 100],
			] as const
		) {
			expect(specimen).toContain(`aria-label="${label}"`);
			expect(specimen).toContain(`aria-valuenow="${value}"`);
			expect(specimen).toContain(`>${value}%</span>`);
		}
		expect(specimen.match(/role="progressbar"/g)).toHaveLength(3);
	});

	it("adds presentation tables without replacing the authored editor table", () => {
		let items = AUDIT_INVENTORY.flatMap(group => group.items);
		let presentationTable = items.find(candidate => candidate.id === "presentation-table");
		let authoredTable = items.find(candidate => candidate.id === "table");

		expect(presentationTable).toEqual({
			id: "presentation-table",
			label: "Presentation tables",
			source: "packages/visuals/src/ui/table.tsx",
			states: ["plain", "contained", "narrow-overflow"],
		});
		expect(authoredTable).toEqual({
			id: "table",
			label: "Tables",
			source: "packages/editor/src/table/chrome.tsx",
			states: ["default", "selected-cell", "toolbar", "overflow"],
		});

		let markup = renderToStaticMarkup(createElement(Foundations));
		let specimen = plate(markup, "presentation-table");
		expect(specimen).toContain('data-audit-item="presentation-table"');
		expect(specimen).toContain('data-table-example="plain"');
		expect(specimen).toContain('data-table-example="contained-narrow"');
		expect(specimen).toContain('data-variant="plain"');
		expect(specimen).toContain('data-variant="contained"');
		expect(specimen.match(/data-slot="table"/g)).toHaveLength(2);
		expect(specimen.match(/aria-label="Deployment activity"/g)).toHaveLength(2);
		expect(specimen).not.toContain("<caption");
		expect(specimen).toContain("Production Europe West with an intentionally long name");
	});

	it("renders controls with their native accessibility states", () => {
		let markup = renderToStaticMarkup(createElement(Controls));

		for (
			let id of [
				"buttons",
				"icon-buttons",
				"links",
				"fields",
				"selections",
				"tabs",
				"menus",
				"dropdowns",
			]
		) {
			expect(markup).toContain(`data-audit-item="${id}"`);
		}
		expect(markup).toContain('aria-label="Add document"');
		expect(markup).toContain("disabled");
		expect(plate(markup, "selections")).toContain(
			'aria-checked="true" aria-label="githubnext/design-notes"',
		);
		expect(plate(markup, "selections")).toContain(
			'aria-checked="false" aria-label="githubnext/chopin"',
		);
		expect(plate(markup, "selections")).toContain('class="navigation-palette-option"');
		expect(markup).not.toContain("design-audit-selection-list");
		expect(markup).toContain('role="menu"');
		expect(plate(markup, "dropdowns")).toContain(
			'class="navigation-account-menu motion-dropdown is-open"',
		);
		expect(plate(markup, "dropdowns")).toContain("Manage repository access");
		expect(markup).not.toContain("design-audit-dropdown-trigger");
		expect(markup).not.toContain('data-slot="select-trigger"');
		for (let id of ["buttons", "icon-buttons", "links", "fields"]) {
			expect(plate(markup, id)).not.toContain("data-audit-state");
		}
		expect(markup).toMatch(/aria-busy="true"[^>]*disabled[^>]*>[\s\S]*data-button-loader/);
		expect(markup).toContain('class="field h-8 w-full px-2 text-sm"');
		expect(markup).toContain('class="app-icon-button btn');
		expect(markup).toContain('class="link text-sm"');
		for (let state of ["hover", "active", "focus"]) {
			expect(markup).toContain(`data-force-state="${state}"`);
		}
	});

	it("shows control states through the production rules", async () => {
		let audit = await Bun.file(new URL("./controls.css", import.meta.url)).text();
		let theme = await Bun.file(new URL("../theme.css", import.meta.url)).text();

		expect(audit).not.toContain(".btn-");
		expect(audit).not.toContain("design-audit-link");
		expect(theme).toContain('&:is(:hover, [data-force-state="hover"]):not(:disabled)');
		expect(theme).toContain('&:is(:active, [data-force-state="active"]):not(:disabled)');
		expect(theme).toContain("@utility link");
	});

	it("renders every application surface and its meaningful states", () => {
		let markup = renderToStaticMarkup(
			createElement(
				"div",
				null,
				createElement(Surfaces),
				createElement(InteractiveSpecimens),
				createElement(BuildBlockerAudit),
			),
		);

		for (let item of AUDIT_INVENTORY.find(group => group.id === "surfaces")!.items) {
			expect(markup).toContain(`data-audit-item="${item.id}"`);
		}
		expect(plate(markup, "dialogs")).toContain('role="group"');
		expect(plate(markup, "dialogs")).not.toContain('aria-modal="true"');
		expect(markup).toContain('aria-current="page"');
		expect(markup).toContain('aria-label="Workspace view"');
		let navigation = plate(markup, "navigation");
		expect(navigation).toContain("project-sidebar-document-current");
		expect(navigation).toContain("project-sidebar-document-ancestor");
		expect(navigation).not.toContain("project-sidebar-child");
		expect(navigation).toContain('data-sidebar-decision-count=""');
		expect(navigation).toContain("Loading documents…");
		expect(navigation).not.toContain("Archived draft");
		expect(plate(markup, "lists")).toContain('class="navigation-palette-option"');
		let accounts = plate(markup, "ai-accounts").replaceAll("&#x27;", "'");
		for (
			let label of [
				"Connected",
				"No Copilot access",
				"Checking…",
				"Not checked",
				"Needs reconnecting",
			]
		) {
			expect(accounts).toContain(`>${label}</span>`);
		}
		expect(accounts).not.toMatch(/Last used|Never used/);
		expect(accounts).toContain("Your GitHub account has no Copilot subscription.");
		expect(accounts).toContain(
			"Chopin couldn't check for Copilot access through your GitHub sign-in. It checks again when you open this page.",
		);
		expect(accounts).not.toContain("Check again");
		expect(accounts).toContain(">Get Copilot<");
		expect(accounts).toContain("Key ending 7Qxa");
		// The action a state asks for is on the row; everything else is in the row's menu.
		expect(accounts).toContain('aria-label="Add key for OpenAI" class="btn btn-sm btn-outline"');
		expect(accounts).toContain('aria-label="More actions for OpenAI"');
		expect(accounts).toContain(">Not connected<");
		expect(accounts).toContain('role="alert"');
		// Its specimens are sections of their own, so the plate runs to the next plate.
		let start = markup.indexOf('data-audit-item="machine-settings"');
		let settings = markup.slice(start, markup.indexOf('class="design-audit-plate"', start))
			.replaceAll("&#x27;", "'");
		for (
			let words of [
				">Settings</h2>",
				"Each Planner",
				"Each build",
				"Runs with 1 vCPU until chopin on this machine can give more",
				"Needs a memory limit of 9 GiB",
				"Large doesn't fit these limits, so each build gets 4 vCPUs and 7 GiB.",
				"Only rival can change these.",
				"Every agent gets the Auto size, and builds run one at a time, until chopin on this machine is updated:",
				"Builds at once",
				"4 builds",
				"16 builds",
				"Builds run one at a time until chopin on this machine is updated:",
			]
		) {
			expect(settings).toContain(words);
		}
		expect(settings.match(/role="radiogroup"/g)).toHaveLength(12);
		// Each specimen leads with the machine's name, in a field only its owner can change.
		expect(settings.match(/<input[^>]*maxLength="64"[^>]*value="(build-box|rack)"/g)).toHaveLength(
			6,
		);
		// Its cards are sections of their own, so the plate runs to the next plate.
		let planStart = markup.indexOf('data-audit-item="plan-state"');
		let planState = markup.slice(
			planStart,
			markup.indexOf('class="design-audit-plate"', planStart),
		);
		for (
			let words of [
				"The plan is a draft: Planning is writing the formal files",
				">Mark ready…</button>",
				">Convert to draft…</button>",
				"It stays a draft until chopin checks revision 14.",
				"Checking the changes",
				"Marked ready by @mona at revision 14",
				"Mark the plan ready to build?",
				'aria-label="Plan: Ready. Marked ready by @mona at revision 14, 1m ago"',
				"Held as a draft by @mona until a member marks it ready or asks the Planner to.",
				'aria-disabled="true" class="btn btn-sm btn-ghost plan-state-action"',
				'data-tooltip="A build is running. Stop it first to convert the plan to a draft."',
			]
		) {
			expect(planState).toContain(words);
		}
		expect(planState.match(/aria-label="Plan state"/g)).toHaveLength(6);
		expect(plate(markup, "lists")).toContain('class="document-status-badge">Archived<');
		let empty = plate(markup, "empty");
		expect(empty).toContain('<p class="project-sidebar-empty">No documents</p>');
		expect(empty).toContain('<p class="project-sidebar-empty">No archived documents</p>');
		expect(empty).toContain("No matching documents");
		expect(markup).toContain('data-chat-entry="true"');
		// The apostrophe React escapes in text, written back, so copy reads as typed.
		let chat = plate(markup, "chat").replaceAll("&#x27;", "'");
		expect(chat).toContain('class="workspace-root');
		expect(chat).toContain('class="composer-surface"');
		expect(chat).toContain('role="toolbar"');
		expect(chat).toContain('class="composer-notice motion-feedback"');
		// The connection is the offline bar alone, and announces nothing itself: the page's one live
		// region does. The machine's state is never drawn in Chat: chopin's quiet note says a message
		// couldn't be taken, and the machine button's dot and menu tell the rest.
		expect(chat).toMatch(/class="offline-bar"[^>]*data-offline-bar=""[^>]*data-warning="true"/);
		expect(chat).not.toMatch(/data-offline-bar=""[^>]*role="(alert|status)"/);
		expect(chat).toContain('data-phase="reconnecting"');
		expect(chat).toContain('data-phase="dropped"');
		expect(chat).not.toContain('data-phase="resumed"');
		expect(chat).not.toContain('data-layer="planner"');
		expect(chat).not.toContain("Back. The reply kept going.");
		expect(chat).toContain(">Reconnect</button>");
		expect(chat).toContain("Couldn't finish the reply.");
		expect(chat).toContain("rate limit was reached (HTTP 429).");
		expect(chat).toContain("Retrying");
		expect(chat).toContain('data-error-banner=""');
		expect(chat).toContain('data-quiet-note=""');
		expect(chat).toContain("Only visible to you");
		expect(chat).toContain(">How to fix");
		expect(chat).toContain("Can't connect to Build box");
		expect(chat).toContain("Connecting to Build box");
		expect(chat).toContain("Build box stepped away. Your work is kept until ");
		expect(chat).toContain("No machine is connected.");
		expect(chat).toContain('data-planner="starting"');
		expect(chat).toContain('data-planner="failing"');
		expect(chat).toContain('data-planner="away"');
		// The machine button's dots beside each state: only a healthy one keeps the machine's green,
		// and no machine connected has no dot at all.
		let cells = chat.split('class="design-audit-planner-presence"')[1]!.split(
			'<div class="design-audit-planner-glyph">',
		).slice(1);
		expect(cells).toHaveLength(6);
		expect(cells[0]).toContain('data-state="connected"');
		for (let cell of cells.slice(1)) expect(cell).not.toContain('data-state="connected"');
		let none = cells.at(-1)!;
		expect(none).toContain("No machine is connected.");
		expect(none).not.toContain("status-dot");
		// chopin's own presence, as the @ menu draws it.
		let presence = chat.split('class="design-audit-planner-presence"')[2]!;
		for (let state of ["active", "connecting", "failing", "away"]) {
			expect(presence).toContain(`class="presence-dot" data-presence="${state}"`);
		}
		expect(chat).toContain('aria-label="Stop generating"');
		expect(chat).toContain("Read-only access");
		expect(chat).toContain("Document archived");
		expect(chat).not.toContain("<textarea");
		expect(chat).not.toContain("design-audit-chat-error");
		expect(plate(markup, "errors")).toContain('class="btn btn-sm btn-outline-danger"');
		expect(plate(markup, "identity")).toContain('class="presence-faces"');
		expect(plate(markup, "identity")).toContain("Editing this question: ");
		expect(plate(markup, "identity")).toContain('class="presence-more"');
		expect(plate(markup, "identity")).toContain("People here: ");
		expect(plate(markup, "decisions")).toContain('class="plan-decisions"');
		expect(markup).toContain("Questions from chopin will appear here");
		expect(markup).toContain('data-relation="orphaned"');
		expect(markup).toContain('data-relation="empty"');
		expect(plate(markup, "resolved-comments")).toContain('class="plan-resolved-comment"');
		expect(plate(markup, "resolved-comments")).toContain("Resolved by olivia");
		expect(plate(markup, "resolved-comments")).toContain(">Reopen</button>");
		expect(markup).toContain('role="alert"');
		expect(markup).toMatch(
			/<button aria-busy="true" class="btn btn-md btn-primary" disabled=""[^>]*>/,
		);
		expect(markup).toContain('data-button-loader=""');
	});

	it("renders every authored-content family through the static editor or record card", () => {
		let markup = renderToStaticMarkup(createElement(AuthoredContent));

		for (let item of AUDIT_INVENTORY.find(group => group.id === "authored-content")!.items) {
			expect(markup).toContain(`data-audit-item="${item.id}"`);
		}
		expect(markup).toContain('role="document"');
		for (let type of ["note", "tip", "important", "warning", "danger"]) {
			expect(callouts).toContain(`type="${type}"`);
		}
		expect(markup).toContain("Research question");
		expect(markup).toContain("Research failed");
	});
});
