import { expect, test } from "bun:test";

import { buildCardLight, machineLight, savedAnswerAsks } from "./machine-light";

import type { SessionTone } from "./session-status";

const TONES: (SessionTone | undefined)[] = [undefined, "neutral", "warning", "danger"];
const PHASES = [undefined, "waiting", "starting", "connecting", "ready"] as const;

/** Each phase against each tone (`undefined`: no words drawn), as `light` or `off`, and `ready`. */
function table(arrived: boolean, connected = true, asked = true) {
	return PHASES.map(phase =>
		TONES.map(tone => {
			let { light, ready } = machineLight({ phase, tone, arrived, connected, asked });
			return `${light ?? "off"}${ready ? " ready" : ""}`;
		})
	);
}

test("the light is on only while the machine is on its way and neutral words say so", () => {
	expect(table(false)).toEqual([
		["off", "off", "off", "off"],
		["off", "waiting", "off", "off"],
		["off", "starting", "off", "off"],
		["off", "connecting", "off", "off"],
		["off ready", "off ready", "off", "off"],
	]);
});

test("once the work has its machine the light never starts, and goes out as ready unless a word warns", () => {
	expect(table(true)).toEqual(PHASES.map(() => ["off ready", "off ready", "off", "off"]));
});

test("without the person's own ask from this page there is no light, whatever the machine does", () => {
	expect(
		table(false, true, false).flat().every(cell =>
			!cell.startsWith("waiting") && !cell.startsWith("starting") && !cell.startsWith("connecting")
		),
	).toBe(true);
});

test("while the room is not connected there is no light and no ready ring, whatever it last said", () => {
	for (let arrived of [false, true]) {
		expect(table(arrived, false).flat().every(cell => cell === "off")).toBe(true);
	}
});

test("a queued build's card has the light while the machine is on its way, and the ring only when the build starts", () => {
	let card = (
		phase: (typeof PHASES)[number],
		build: "queued" | "starting" | "running" | "stopped" | "failed" | undefined,
		tone?: SessionTone,
		connected = true,
		asked = true,
	) => {
		let { light, ready } = buildCardLight({ phase, build, tone, connected, asked });
		return `${light ?? "off"}${ready ? " ready" : ""}`;
	};
	// Queued while the machine is on its way: on, in the placement's own tone or Queued's neutral.
	expect(card("waiting", "queued", "neutral")).toBe("waiting");
	expect(card("starting", "queued")).toBe("starting");
	expect(card("connecting", "queued")).toBe("connecting");
	// The pool has no machine of its OS, or new starts are paused: no light.
	expect(card("waiting", "queued", "warning")).toBe("off");
	// Still queued on a ready machine, waiting for room: out, with no ring.
	expect(card("ready", "queued")).toBe("off");
	// The build starts there: out as ready.
	expect(card("connecting", "starting")).toBe("off ready");
	expect(card("ready", "running")).toBe("off ready");
	// It ended without starting, or the room lost its connection: out, with no ring.
	expect(card("connecting", "stopped")).toBe("off");
	expect(card("connecting", "failed")).toBe("off");
	expect(card("connecting", undefined)).toBe("off");
	expect(card("starting", "queued", undefined, false)).toBe("off");
	// Somebody else's build, or one this person didn't start from this page: no light.
	expect(card("starting", "queued", undefined, true, false)).toBe("off");
	expect(card("ready", "running", undefined, false)).toBe("off");
});

test("only a taken Save the server says the Planner acts on in a turn of its own asks for the machine", () => {
	let turns = [true, false, undefined] as const;
	expect(turns.map(plannerTurn => savedAnswerAsks({ ok: true, plannerTurn }))).toEqual([
		true,
		false,
		false,
	]);
	// A stale, invalid or already resolved Save is refused, and asks for nothing.
	expect(turns.map(plannerTurn => savedAnswerAsks({ ok: false, plannerTurn }))).toEqual([
		false,
		false,
		false,
	]);
});
