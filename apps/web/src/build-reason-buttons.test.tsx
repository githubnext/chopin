import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup as render } from "react-dom/server";

import { draftRefusalCopy } from "./build-model";
import { BuildPlanButton } from "./build-plan-button";
import { REFUSALS, RUN_REASONS } from "@chopin/protocol/reasons";
import type { BuildLook } from "./build-model";
import type { RefusalCode } from "@chopin/protocol/reasons";
import { githubWithdrawn } from "../../connector/src/told-chopin";
import { BUILD_DIDNT_START, DOCUMENT_CHANGED, NO_TASKS } from "../../server/src/tasks/start-build";
import {
	DOCUMENT_CHANGED_AS_PRESSED,
	DRAFT_SILENT,
	HOLD_TIMED_OUT,
	REVISION_CHANGED,
} from "../../server/src/tasks/build-holds";

const REFUSAL_CODES = Object.keys(REFUSALS) as RefusalCode[];

/** The text of every button a build's look draws for someone who can edit. */
function buttons(look: BuildLook): string[] {
	let markup = render(
		createElement(BuildPlanButton, {
			build: { look, press: () => {}, rebuild: () => {}, cancel: async () => {} } as never,
			canEdit: true,
			onHover: () => {},
			onOpen: () => {},
		}),
	);
	return [...markup.matchAll(/<button\b[^>]*>(.*?)<\/button>/gs)]
		.map(match => match[1]!.replace(/<[^>]*>/g, "").trim())
		.filter(Boolean);
}

/** The buttons a reason tells its reader to select or press. */
function named(reason: string): string[] {
	return [...reason.matchAll(/\b(?:select|press) (.+?)(?=,| to | once | when |\.|$)/gi)]
		.map(match => match[1]!);
}

/** Why a one-click Build plan didn't build, as the presser's page and everyone else read it. */
const ONE_CLICK = [
	HOLD_TIMED_OUT,
	DRAFT_SILENT,
	DOCUMENT_CHANGED_AS_PRESSED,
	REVISION_CHANGED,
	DOCUMENT_CHANGED,
	NO_TASKS,
	BUILD_DIDNT_START,
	...REFUSAL_CODES.map(reason => draftRefusalCopy("anything", "planner-not-attached", reason)!),
	draftRefusalCopy("anything", "planner-not-attached")!,
];

/** Why a build ended: a first build's, read beside Build plan, or a rebuild's, beside Retry. */
const FAILED_BUILD = [
	RUN_REASONS["no-room"](),
	RUN_REASONS["machine-lost"](),
	githubWithdrawn("octo/app", "repository-forbidden"),
	githubWithdrawn("octo/app", "starter-cannot-push"),
];

test("every one-click reason names only Build plan, the button its readers see", () => {
	let presser = buttons({ kind: "stopped", tip: "", retry: true });
	let others = buttons({ kind: "plan" });
	expect(presser).toContain("Build plan");
	expect(others).toContain("Build plan");
	let naming = ONE_CLICK.filter(reason => named(reason).length > 0);
	expect(naming.length).toBeGreaterThan(5);
	for (let reason of ONE_CLICK) {
		for (let label of named(reason)) {
			expect({ reason, label, presser: presser.includes(label) }).toEqual({
				reason,
				label,
				presser: true,
			});
			expect({ reason, label, others: others.includes(label) }).toEqual({
				reason,
				label,
				others: true,
			});
		}
	}
});

test("every reason a build ended with names only a button both of its views show", () => {
	// A first build that ended reads as stopped, beside Build plan; a rebuild that failed, beside Retry.
	let first = buttons({ kind: "stopped", tip: "", retry: true });
	let rebuild = buttons({ kind: "failed", tip: "", retry: true });
	expect(first).toContain("Build plan");
	expect(rebuild).toContain("Retry");
	for (let reason of FAILED_BUILD) {
		for (let label of named(reason)) {
			expect({ reason, label, first: first.includes(label), rebuild: rebuild.includes(label) })
				.toEqual({ reason, label, first: true, rebuild: true });
		}
	}
});

test("no build reason calls the press by another name", () => {
	for (let reason of [...ONE_CLICK, ...FAILED_BUILD]) {
		expect({ reason, again: /\bbuild again\b/i.test(reason) }).toEqual({ reason, again: false });
	}
});
