import { describe, expect, test } from "bun:test";
import { runnerPhase } from "./runner-phase";

// A LemmaScript proof of runner-phase.ts shows each phase holds exactly when below,
// and that it agrees with the TLA+ model's phase (with "coming" = paired-not-connected + connected fresh spares).
describe("runnerPhase", () => {
	test("is each phase exactly when §23 says", () => {
		for (let open of [false, true]) {
			for (let started of [false, true]) {
				for (let connected of [false, true]) {
					for (let place = -2; place <= 4; place++) {
						for (let coming = 0; coming <= 4; coming++) {
							let phase = runnerPhase(open, started, connected, place, coming);
							expect(phase === "ready").toBe(open && started);
							expect(phase === "connecting").toBe(open && !started && connected);
							expect(phase === "none").toBe(!open && place < 0);
							expect(phase === "waiting").toBe(!open && place >= 0 && place >= coming);
							expect(phase === "starting").toBe(
								(open && !started && !connected) || (!open && place >= 0 && place < coming),
							);
						}
					}
				}
			}
		}
	});
});
