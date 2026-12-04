import { expect, test } from "bun:test";
import { parse } from "@chopin/dialect/parse";

import * as room from "../plan/room";
import { canonical } from "../mcp/create";
import { spikeReport } from "./spikes";

const IMAGE = `/images/${"a".repeat(64)}.png`;

test("a submitted spike's report leads with its headline and recommendation, then its findings and screenshots", () => {
	let report = spikeReport({
		headline: "Drag handles work on touch with a 44px target",
		findings: ["Pointer events fire on iOS Safari.", "A <div> handle {needs} padding."],
		recommendation: "Keep drag handles; size them to 44px.",
		images: [IMAGE],
	});
	let checked = canonical(report);
	expect("source" in checked).toBe(true);
	let source = "source" in checked ? checked.source : report;
	expect(source).toContain("**Drag handles work on touch with a 44px target**");
	expect(source).toContain("- Pointer events fire on iOS Safari.");
	expect(source).toContain("**Recommendation:** Keep drag handles");
	// The recommendation leads; the findings that support it follow.
	expect(source.indexOf("**Recommendation:**")).toBeLessThan(source.indexOf("- Pointer events"));
	expect(source).toContain(`![Prototype screenshot 1](${IMAGE})`);
	room.validate(source);
	expect(parse(source).children).toHaveLength(4);
});

test("over-escaped quotes from an agent's tool call read as plain quotes", () => {
	let report = spikeReport({
		headline: 'Use \\"No notes yet\\"',
		findings: ["It\\'s clear."],
		recommendation: 'Show \\"No notes yet\\" in a card.',
		images: [],
	});
	expect(report).not.toContain("\\");
	expect(report).toContain('Show "No notes yet" in a card.');
});
