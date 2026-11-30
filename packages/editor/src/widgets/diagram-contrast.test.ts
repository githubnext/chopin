import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";

import { channels, contrast, toOklab } from "./code-theme";
import { nightLightness, nightSurface, readableInk } from "./diagram-contrast";

const THEME = readFileSync(new URL("../../../visuals/theme.css", import.meta.url), "utf8");
const NIGHT_START = THEME.indexOf(':root[data-theme="dark"] {');

/** The page's primary ink and the page itself, by day and at night (theme.css). */
const DAY = { ink: "#0e0d0a", page: "#ffffff" };
const NIGHT = { ink: "#eeede9", page: "#21201d" };

function hue(colour: string): number {
	let [, a, b] = toOklab(channels(colour));
	return ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360;
}

function lightness(colour: string): number {
	return toOklab(channels(colour))[0];
}

/** The OKLCH lightness of each numbered step of every colour ramp, by day or at night. */
function ramps(part: string): Map<string, number> {
	let steps = new Map<string, number>();
	for (let [, name, l] of part.matchAll(/(--color-[a-z]+-\d+):\s*oklch\(([\d.]+) /g)) {
		steps.set(name!, Number(l));
	}
	return steps;
}

/** Fills authors write for Mermaid's light page, as the audit's specimens and its kinds do. */
const PASTELS = [
	"#ffe0b2",
	"#e1f5fe",
	"#fce4ec",
	"#fff9c4",
	"#fff3cd",
	"#d4edda",
	"#fff8e1",
	"#ffebee",
	"#e8f5e9",
	"#ffcdd2",
	"#bcd6fe",
	"#ffb778",
	"#eeeeee",
	"#ffffff",
];

describe("a drawing's own colours in the page's theme", () => {
	it("turns lightness over at night as each of Chopin's colour ramps does, step by step", () => {
		let day = ramps(THEME.slice(0, NIGHT_START));
		let night = ramps(THEME.slice(NIGHT_START));
		let checked = 0;
		for (let [name, l] of day) {
			let step = Number(name.split("-").at(-1));
			if (step < 3 || step > 8 || !night.has(name)) continue;
			expect(Math.abs(nightLightness(l) - night.get(name)!)).toBeLessThan(0.03);
			checked++;
		}
		expect(checked).toBeGreaterThanOrEqual(24);
	});

	it("turns an author's pastel into its own hue at night, where the night's ink reads", () => {
		for (let pastel of PASTELS) {
			let turned = nightSurface(pastel);
			expect(contrast(NIGHT.ink, turned)).toBeGreaterThanOrEqual(4.5);
			expect(lightness(turned)).toBeLessThan(0.6);
			let [, a, b] = toOklab(channels(pastel));
			if (Math.hypot(a, b) > 0.02) {
				let drift = Math.abs(hue(turned) - hue(pastel));
				expect(Math.min(drift, 360 - drift)).toBeLessThan(12);
			}
		}
		// White, the page by day, is the page at night.
		expect(contrast(nightSurface("#ffffff"), NIGHT.page)).toBeLessThan(1.1);
	});

	it("keeps a dark or solid colour as its author chose it", () => {
		for (let colour of ["#1a237e", "#08427b", "#1168bd", "#c62828", "#21201d"]) {
			expect(nightSurface(colour)).toBe(colour);
		}
	});

	it("keeps words that already read", () => {
		expect(readableInk("#01579b", "#e1f5fe", 4.5, [DAY.ink, DAY.page])).toBe("#01579b");
		expect(readableInk(NIGHT.ink, NIGHT.page, 4.5, [NIGHT.ink, NIGHT.page])).toBe(NIGHT.ink);
	});

	it("keeps an author's coloured words in their hue, lightened on a night surface", () => {
		let ground = nightSurface("#e1f5fe");
		let ink = readableInk("#01579b", ground, 4.5, [NIGHT.ink, NIGHT.page]);
		expect(contrast(ink, ground)).toBeGreaterThanOrEqual(4.5);
		expect(lightness(ink)).toBeGreaterThan(lightness("#01579b"));
		let drift = Math.abs(hue(ink) - hue("#01579b"));
		expect(Math.min(drift, 360 - drift)).toBeLessThan(12);
	});

	it("gives grey and black words the page's ink that reads", () => {
		// A packet's or a tree's black words on the night page take the night's primary ink.
		expect(readableInk("#000000", NIGHT.page, 4.5, [NIGHT.ink, NIGHT.page])).toBe(NIGHT.ink);
		// The night's light ink on a pastel nobody turned (a C4 grey box by day, or a light row)
		// takes the page's colour, as a filled control's label does.
		expect(readableInk(NIGHT.ink, "#fff8e1", 4.5, [NIGHT.ink, NIGHT.page])).toBe(NIGHT.page);
		// By day, the primary ink on C4's dark blue takes the white page.
		expect(readableInk(DAY.ink, "#08427b", 4.5, [DAY.ink, DAY.page])).toBe(DAY.page);
	});

	it("reaches AA on a middle grey where neither of the page's inks does", () => {
		let ground = "#78706e";
		expect(contrast(NIGHT.ink, ground)).toBeLessThan(4.5);
		expect(contrast(NIGHT.page, ground)).toBeLessThan(4.5);
		let ink = readableInk(NIGHT.ink, ground, 4.5, [NIGHT.ink, NIGHT.page]);
		expect(contrast(ink, ground)).toBeGreaterThanOrEqual(4.5);
	});
});
