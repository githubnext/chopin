import { describe, expect, it } from "bun:test";

import {
	describeWireframePart,
	describeWireframeProblem,
	wireframeCallouts,
	wireframeLabel,
} from "./outline";
import { parseWireframe } from "./parse";

import type { Wireframe } from "./schema";

function tree(source: string): Wireframe {
	let result = parseWireframe(source);
	if (!result.ok) throw new Error(JSON.stringify(result.problems));
	return result.wireframe;
}

describe("wireframe callouts", () => {
	it("numbers notes in reading order and marks the part each one points at", () => {
		let wireframe = tree(`panel "Settings"
  input "Members" #search
  button "Save" primary
  note "Replaces the free-text field" -> #search
  note "Saves every tab" -> button`);
		let { callouts, marks } = wireframeCallouts(wireframe);
		let [input, button] = wireframe.nodes[0]!.children;
		expect(callouts.map(({ number, text }) => [number, text])).toEqual([
			[1, "Replaces the free-text field"],
			[2, "Saves every tab"],
		]);
		expect(callouts[0]!.target).toBe(input);
		expect(marks.get(input!)).toEqual([1]);
		expect(marks.get(button!)).toEqual([2]);
	});

	it("gathers several notes on one target", () => {
		let wireframe = tree(`card #c
  title "Card"
note "First" -> #c
note "Second" -> #c`);
		expect(wireframeCallouts(wireframe).marks.get(wireframe.nodes[0]!)).toEqual([1, 2]);
	});
});

describe("wireframe label", () => {
	it("names the region after the top-level label", () => {
		expect(wireframeLabel(tree(`panel "Implementation"\n  text "Hi"`))).toBe(
			"Implementation wireframe",
		);
	});

	it("falls back to the first title inside, then to the kind of thing it is", () => {
		expect(wireframeLabel(tree(`stack\n  row\n    title "Inbox"`))).toBe("Inbox wireframe");
		expect(wireframeLabel(tree(`row\n  button "Go"`))).toBe("Wireframe");
	});

	it("keeps a multi-line label on one line", () => {
		let span = { start: 1, end: 1 };
		expect(wireframeLabel(tree(`panel "Two\\nlines"`))).toBe("Two lines wireframe");
		expect(
			wireframeLabel({
				nodes: [{
					kind: "panel",
					label: "Two \t\n \n  lines",
					props: {},
					flags: [],
					items: [],
					children: [],
					span,
				}],
			}),
		).toBe("Two lines wireframe");
		expect(
			wireframeLabel({
				nodes: [{
					kind: "panel",
					label: "A\t\tB",
					props: {},
					flags: [],
					items: [],
					children: [],
					span,
				}],
			}),
		).toBe("A\t\tB wireframe");
	});

	it("handles long tab-only labels without quadratic backtracking", () => {
		let tabs = "\t".repeat(100_000);
		let started = process.cpuUsage();
		expect(
			wireframeLabel({
				nodes: [{
					kind: "panel",
					label: tabs,
					props: {},
					flags: [],
					items: [],
					children: [],
					span: { start: 1, end: 1 },
				}],
			}),
		).toBe(`${tabs} wireframe`);
		let cpu = process.cpuUsage(started);
		expect((cpu.user + cpu.system) / 1_000).toBeLessThan(200);
	});
});

describe("wireframe text alternative", () => {
	it("says what a part is, what it says and what state it is in", () => {
		let [panel] = tree(`panel "P"
  button "Delete" danger disabled
  badge "blocked" tone=danger
  disclosure "Tasks"
  tabs active=2
    - One
    - Two
  input "Name" placeholder="Ada"
  row flow
    text "a"
    text "b"`).nodes;
		expect(panel!.children.map(describeWireframePart)).toEqual([
			"Button “Delete”, danger, disabled",
			"Badge “blocked”, danger",
			"Disclosure “Tasks”, closed",
			"Tabs, “Two” selected",
			"Field “Name”, placeholder “Ada”",
			"Row, a sequence",
		]);
	});

	it("selects the first tab when none is chosen", () => {
		expect(describeWireframePart(tree(`tabs\n  - A\n  - B`).nodes[0]!)).toBe(
			"Tabs, “A” selected",
		);
	});
});

describe("wireframe problems", () => {
	it("leads with the first problem's line", () => {
		let result = parseWireframe(`panel\n  buton "x"`);
		expect(result.ok).toBe(false);
		if (result.ok) return;
		expect(describeWireframeProblem(result.problems)).toBe('Line 2: Unknown kind "buton".');
	});

	it("counts the rest", () => {
		expect(
			describeWireframeProblem([
				{ line: 1, message: "A." },
				{ line: 3, message: "B." },
				{ line: 4, message: "C." },
			]),
		).toBe("Line 1: A. (2 more problems)");
	});
});

describe("low-fidelity text alternative", () => {
	it("names the new kinds and states their shape", () => {
		let [root] = tree(`stack
  box shaded h=lg w=2
  fill "Chart"
  lines n=3
  icon repeat=4
  grid cols=2 repeat=2
  nav vertical n=5 active=1
  list n=2
  header flush`).nodes;
		expect(root!.children.map(describeWireframePart)).toEqual([
			"Box, shaded",
			"Placeholder “Chart”",
			"Text, 3 lines",
			"Icon, repeated 4 times",
			"Grid, repeated 2 times, 2 columns",
			"Navigation, 5 items",
			"List, 2 items",
			"Header, flush",
		]);
	});

	it("defaults lines and columns", () => {
		let [lines, grid] = tree("lines\ngrid").nodes;
		expect(describeWireframePart(lines!)).toBe("Text, 2 lines");
		expect(describeWireframePart(grid!)).toBe("Grid, 3 columns");
	});

	it("does not announce layout-only properties", () => {
		expect(describeWireframePart(tree("card w=3 h=md width=sm").nodes[0]!)).toBe("Card");
	});

	it("does not describe items that were written out as n", () => {
		expect(describeWireframePart(tree("nav\n  - A\n  - B").nodes[0]!)).toBe("Navigation");
	});
});
