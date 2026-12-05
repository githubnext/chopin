import { expect, test } from "bun:test";

import { machineLight } from "./machine-light";

import type { SessionTone } from "./session-status";

const TONES: (SessionTone | undefined)[] = [undefined, "neutral", "warning", "danger"];
const PHASES = [undefined, "waiting", "starting", "connecting", "ready"] as const;

/** Each phase against each tone (`undefined`: no words drawn), as `light` or `off`. */
function lights(arrived: boolean) {
	return PHASES.map(phase => TONES.map(tone => machineLight(phase, tone, arrived).light ?? "off"));
}

/** Each phase against each tone, as whether a light going out then goes out as ready. */
function readies(arrived: boolean) {
	return PHASES.map(phase => TONES.map(tone => machineLight(phase, tone, arrived).ready));
}

test("the light is on only while the machine is on its way and neutral words say so", () => {
	expect(lights(false)).toEqual([
		["off", "off", "off", "off"],
		["off", "waiting", "off", "off"],
		["off", "starting", "off", "off"],
		["off", "connecting", "off", "off"],
		["off", "off", "off", "off"],
	]);
});

test("the light never starts once the work has its machine, even while the words still read neutral", () => {
	expect(lights(true).flat().every(light => light === "off")).toBe(true);
});

test("it goes out as ready only where the machine or the work says so and no word warns or failed", () => {
	expect(readies(false)).toEqual([
		[false, false, false, false],
		[false, false, false, false],
		[false, false, false, false],
		[false, false, false, false],
		[true, true, false, false],
	]);
	expect(readies(true)).toEqual(PHASES.map(() => [true, true, false, false]));
});
