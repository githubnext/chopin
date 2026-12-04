import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { RunnerPool, sizeWords } from "./runner-pool";

import type { PoolGroup } from "../machine-summary";

const counts: PoolGroup["counts"] = [
	{ os: "linux", runners: 14, spares: 2, waiting: 0 },
	{ os: "windows", runners: 3, spares: 1, waiting: 1 },
];

/** The words a page shows, tags dropped and spaces kept as one. */
function words(markup: string) {
	return markup.replace(/<script>.*?<\/script>/g, "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ")
		.trim();
}

test("a runner size reads as its vCPUs and its memory", () => {
	expect(sizeWords(8)).toEqual({ cpus: "8 vCPU", memory: "32 GB RAM" });
	expect(sizeWords(2)).toEqual({ cpus: "2 vCPU", memory: "8 GB RAM" });
});

test("an operator sets each OS's runner size on its own card and saves both with one Save; everyone reads the card", () => {
	let operator = renderToStaticMarkup(
		<RunnerPool
			onSaved={() => {}}
			pool={{ sizes: { linux: 8, windows: 16 }, operator: true, counts }}
		/>,
	);
	// Linux shown first: its card, a slider over its sizes, its counts, and one Save.
	expect(operator).toMatch(/<button[^>]*aria-pressed="true"[^>]*>.*?Linux<\/button>/);
	expect(operator).toMatch(/<section aria-label="Linux runners"[^>]*>/);
	expect(operator.match(/<input[^>]*type="range"/g)?.length).toBe(1);
	expect(operator).toMatch(/<input[^>]*max="4"[^>]*min="0"[^>]*type="range" value="2"/);
	expect(words(operator)).toContain(
		"Linux Windows Each Linux runner 8 vCPU 32 GB RAM 2 4 8 16 32 Running 14 Idle 2 Queued 0 Save",
	);
	// The chosen size is the one tick drawn in primary ink, and every stop up to it is on.
	expect(operator.match(/class="runner-size-tick" data-chosen="true"/g)?.length).toBe(1);
	expect(operator).toMatch(/data-chosen="true">8<\/span>/);
	expect(operator.match(/class="runner-size-stop" data-on="true"/g)?.length).toBe(3);
	// Nothing to save until a size moves.
	expect(operator).toMatch(/<button[^>]*disabled=""[^>]*>Save<\/button>/);
	let member = renderToStaticMarkup(
		<RunnerPool onSaved={() => {}} pool={{ sizes: { linux: 2, windows: 4 }, counts }} />,
	);
	// Everyone else reads the same card, its slider not theirs to move, and has no Save.
	expect(member).toMatch(/<input[^>]*disabled=""[^>]*type="range"/);
	expect(member).not.toContain("Save");
	expect(words(member)).toContain("Each Linux runner 2 vCPU 8 GB RAM");
});
