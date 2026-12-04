import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { readExceptions } from "./exceptions";
import { applyExceptions, inspect, loadPolicy } from "./scan";
import { extractSource } from "./source";

import type { TokenPolicy } from "./policy";

let root = resolve(import.meta.dir, "../..");
let exceptions = readExceptions(join(root, "scripts/design-contract/exceptions.json"));
let policy: TokenPolicy | undefined;

/**
 * The policy every source is checked against. It reads every source of the design contract, so the
 * first test to ask loads it, within its own time.
 */
function loadedPolicy() {
	return policy ??= loadPolicy(root);
}

/** A whole scan's budget, for the test that loads the policy. */
const SCAN = 60_000;

function check(file: string, change: (source: string) => string) {
	let source = readFileSync(join(root, file), "utf8");
	let allowed = exceptions.filter(entry => entry.file === file);
	let findings = (text: string) => inspect(file, extractSource(file, text), loadedPolicy());
	expect(applyExceptions(findings(source), allowed)).toEqual([]);
	let changed = change(source);
	expect(changed).not.toBe(source);
	return applyExceptions(findings(changed), allowed);
}

describe("reviewed dynamic boundaries stay narrow", () => {
	test("a specimen font-size waiver never covers a literal replacement", () => {
		let errors = check(
			"apps/web/src/design-audit/foundations.tsx",
			source => source.replace("fontSize: `var(${size})`", 'fontSize: "9px"'),
		);
		expect(errors.some(error => error.includes("font-size: 9px"))).toBe(true);
		expect(errors.some(error => error.startsWith("Stale design exception"))).toBe(true);
	}, SCAN);

	test("a participant-color waiver never covers a hardcoded interface color", () => {
		let errors = check(
			"packages/editor/src/face.tsx",
			source =>
				source.replace(
					"background: `color-mix(in srgb, ${tone} 18%, var(--color-page))`",
					'background: "#123456"',
				),
		);
		expect(errors.some(error => error.includes("background: #123456"))).toBe(true);
	}, SCAN);

	test("a wrapper prop-spread waiver never covers an additional inline style", () => {
		let errors = check(
			"packages/icons/src/icon.tsx",
			source => source.replace("{...props}", '{...props} style={{ color: "red" }}'),
		);
		expect(errors.some(error => error.includes("color: red"))).toBe(true);
	}, SCAN);

	test("changing a reviewed wrapper body cannot hide behind the same spread expression", () => {
		let errors = check(
			"packages/icons/src/icon.tsx",
			source => source.replace("{...props}", '{...Object.assign(props, {style:{color:"red"}})}'),
		);
		expect(
			errors.some(error =>
				error.includes("reviewed dynamic owner changed") || error.includes("dynamic style requires")
			),
		).toBe(true);
	}, SCAN);

	test("new dynamic sinks fail even in an already reviewed file", () => {
		let errors = check(
			"packages/icons/src/icon.tsx",
			source => `${source}\nfunction Unreviewed({color}) { return <span style={{color}} />; }`,
		);
		expect(errors.some(error => error.includes("dynamic style requires"))).toBe(true);
	}, SCAN);
});
