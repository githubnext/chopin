import { describe, expect, test } from "bun:test";
import { runnerPhase } from "./runner-phase";

// Each phase holds exactly when below, and "coming" counts paired-not-connected VMs plus connected fresh spares.
describe("runnerPhase", () => {
	test("is each phase exactly when its rule says", () => {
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
