import { describe, expect, it } from "bun:test";

import { machineMayOf } from "./machine-may";
import { runnerKey } from "./runner-key";

import type { StoredMachine } from "../storage/model";

const NOW = new Date("2026-12-04T09:00:00Z");

/**
 * `machineMayOf` on every case of its finite domain gives exactly what the gate's model proves: never
 * for a machine Chopin doesn't know or a person's own machine, never without a document, and for a
 * pool machine exactly while it is unrevoked, unspent and leased under the key of the launch, whose
 * requester, where unknown, is the runner's own.
 */
describe("the credential gate's storage decision, case by case as proved", () => {
	it("a person's own machine never; a pool machine exactly while unrevoked, unspent, a document named, and leased under its key", () => {
		expect(machineMayOf(undefined, "D_1", "U_1")).toBe(false);
		let cases = 1;
		for (let kind of ["user", "pool"] as const) {
			for (let revokedAt of [undefined, NOW]) {
				for (let spentAt of [undefined, NOW]) {
					for (let leased of [undefined, "D_1", "D_2"]) {
						for (let documentId of [undefined, "D_1"]) {
							for (let requester of [undefined, "U_1", "U_2"]) {
								let machine = {
									owner: kind === "pool" ? { kind: "pool" } : { kind: "user", userId: "U_1" },
									...revokedAt ? { revokedAt } : {},
									...spentAt ? { spentAt } : {},
									...leased
										? {
											lease: {
												key: runnerKey(leased, "U_1"),
												document: leased,
												userId: "U_1",
												at: NOW,
											},
										}
										: {},
								} as StoredMachine;
								let proved = kind === "pool" && revokedAt === undefined && spentAt === undefined
									&& documentId !== undefined && leased !== undefined
									&& runnerKey(leased, "U_1") === runnerKey(documentId, requester ?? "U_1");
								expect(machineMayOf(machine, documentId, requester)).toBe(proved);
								cases++;
							}
						}
					}
				}
			}
		}
		expect(cases).toBe(145);
	});
});
