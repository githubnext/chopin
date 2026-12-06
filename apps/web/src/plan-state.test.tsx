import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { PlanStateCard } from "./plan-state";
import { planStateLook } from "./plan-state-model";

import type { PlanStateView } from "@chopin/protocol/implementation";

let ready: PlanStateView = {
	state: "ready",
	reason: "Spec and tests are in and published",
	revision: 14,
	by: { kind: "planner" },
	at: "2026-12-01T10:04:00.000Z",
	seq: 1,
};
let now = Date.parse("2026-12-01T10:10:00.000Z");

/** The card's action button, as the page draws it. */
function action(building?: { stoppable: boolean }) {
	let look = planStateLook(ready, 14, now, true, building);
	let markup = renderToStaticMarkup(createElement(PlanStateCard, { look, onAction: () => {} }));
	let button = markup.match(/<button[^>]*>Convert to draft…<\/button>/)?.[0];
	if (!button) throw new Error(`no Convert to draft in ${markup}`);
	let described = button.match(/aria-describedby="([^"]+)"/)?.[1];
	let description = described
		? markup.match(new RegExp(`<span class="sr-only" id="${described}">([^<]*)</span>`))?.[1]
		: undefined;
	return { button, description };
}

test("Convert to draft is greyed out while a build runs, its reason its tooltip and description", () => {
	let { button, description } = action({ stoppable: true });
	expect(button).toContain('aria-disabled="true"');
	expect(button).toContain(
		'data-tooltip="A build is running. Stop it first to convert the plan to a draft."',
	);
	// A text button shows the shared tooltip only when it says more than its label.
	expect(button).toContain('data-tooltip-detail=""');
	expect(description).toBe("A build is running. Stop it first to convert the plan to a draft.");
	// Greyed out, not removed: it stays a button a keyboard reaches, with no native `disabled`.
	expect(button).not.toMatch(/\sdisabled=""/);
});

test("Convert to draft is an ordinary button again once no build runs", () => {
	let { button, description } = action();
	expect(button).not.toContain("aria-disabled");
	expect(button).not.toContain("data-tooltip");
	expect(description).toBeUndefined();
});
