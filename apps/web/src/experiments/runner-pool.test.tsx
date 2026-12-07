import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { markupText } from "../html-markup.test-fixtures";
import { RunnerPool, sizeNote, sizeWords } from "./runner-pool";

import type { PoolGroup } from "../pool-summary";

const counts: PoolGroup["counts"] = [
	{ os: "linux", runners: 14, spares: 2, waiting: 0 },
	{ os: "windows", runners: 3, spares: 1, waiting: 1 },
];

/** The words a page shows, tags dropped and spaces kept as one. */
function words(markup: string) {
	return markupText(markup, {
		excludeTags: ["script", "style"],
		separator: " ",
		collapseWhitespace: true,
	});
}

test("a runner size reads as its vCPUs and its memory", () => {
	expect(sizeWords(8)).toEqual({ cpus: "8 vCPU", memory: "32 GB RAM" });
	expect(sizeWords(2)).toEqual({ cpus: "2 vCPU", memory: "8 GB RAM" });
});

test("a card says when its VMs were made at another size than new ones get, and nothing when they agree", () => {
	expect(sizeNote(8, [{ cores: 16, machines: 3 }])).toBe(
		"3 VMs at 16 vCPU; new VMs are 8 vCPU after the next pool deploy",
	);
	expect(
		sizeNote(8, [{ cores: 16, machines: 1 }, { cores: 8, machines: 2 }, { cores: 4, machines: 2 }]),
	)
		.toBe("1 VM at 16 vCPU and 2 VMs at 4 vCPU; new VMs are 8 vCPU after the next pool deploy");
	expect(sizeNote(8, [{ cores: 8, machines: 3 }])).toBeUndefined();
	expect(sizeNote(8, [])).toBeUndefined();
	// The card reads the saved size, whatever the slider shows.
	let resized = renderToStaticMarkup(
		<RunnerPool
			onSaved={() => {}}
			pool={{
				sizes: { linux: 8, windows: 8 },
				counts: [{
					os: "linux",
					runners: 3,
					spares: 0,
					waiting: 0,
					made: [{ cores: 16, machines: 3 }],
				}],
			}}
		/>,
	);
	expect(words(resized)).toContain(
		"3 VMs at 16 vCPU; new VMs are 8 vCPU after the next pool deploy",
	);
	let agreed = renderToStaticMarkup(
		<RunnerPool
			onSaved={() => {}}
			pool={{
				sizes: { linux: 8, windows: 8 },
				counts: [{
					os: "linux",
					runners: 3,
					spares: 0,
					waiting: 0,
					made: [{ cores: 8, machines: 3 }],
				}],
			}}
		/>,
	);
	expect(words(agreed)).not.toContain("pool deploy");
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
