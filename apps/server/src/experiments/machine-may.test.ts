import { describe, expect, it } from "bun:test";

import { testLease } from "../storage/contract-support";
import { machine } from "../storage/machine-contract";
import { MemoryStorage } from "../storage/memory/adapter";
import { machineMayOf, storedMachineMay } from "./machine-may";
import { runnerKey } from "./runner-key";

import type { StoredMachine } from "../storage/model";

const NOW = new Date("2026-12-04T09:00:00Z");

describe("whether a machine may hold a launch's credential", () => {
	let person = { owner: { kind: "user", userId: "U_1" } } as StoredMachine;
	let runner = (document: string, over: Partial<StoredMachine> = {}) =>
		({
			owner: { kind: "pool" },
			lease: { key: runnerKey(document, "U_1"), document, userId: "U_1", at: NOW },
			...over,
		}) as StoredMachine;

	it("is no for a machine Chopin doesn't know, or one it revoked", () => {
		expect(machineMayOf(undefined, "D_1", "U_1")).toBe(false);
		expect(machineMayOf({ ...person, revokedAt: NOW }, "D_1", "U_1")).toBe(false);
		expect(machineMayOf(runner("D_1", { revokedAt: NOW }), "D_1", "U_1")).toBe(false);
	});

	it("leaves a person's machine to its own checks, with or without a document", () => {
		expect(machineMayOf(person, "D_1", "U_1")).toBe(true);
		expect(machineMayOf(person)).toBe(true);
	});

	it("is yes on a pool machine for a launch of the document it is the runner of, whoever asked", () => {
		expect(machineMayOf(runner("D_1"), "D_1", "U_1")).toBe(true);
		expect(machineMayOf(runner("D_1"), "D_1", "U_2")).toBe(true);
		// A sweep that knows no requester: the runner's own stands for it.
		expect(machineMayOf(runner("D_1"), "D_1")).toBe(true);
	});

	it("is no on a pool machine for a launch that names no document, or another one", () => {
		expect(machineMayOf(runner("D_1"))).toBe(false);
		expect(machineMayOf(runner("D_1"), undefined, "U_1")).toBe(false);
		expect(machineMayOf(runner("D_1"), "D_2", "U_1")).toBe(false);
	});

	it("is no on a pool machine that is a spare, or spent", () => {
		expect(machineMayOf({ owner: { kind: "pool" } } as StoredMachine, "D_1", "U_1")).toBe(false);
		expect(machineMayOf(runner("D_1", { spentAt: NOW }), "D_1", "U_1")).toBe(false);
	});

	it("reads the machine from storage when it is given by id, as storage has it now", async () => {
		let storage = new MemoryStorage();
		let pooled = machine("U_1", { owner: { kind: "pool" }, repositories: [], autoRun: false });
		delete pooled.credentials;
		await storage.machines.create(pooled);
		let may = storedMachineMay(storage.machines);
		expect(await may("M_unknown", "ai-launch", "D_1", "U_1")).toBe(false);
		expect(await may(pooled.id, "ai-launch", "D_1", "U_1")).toBe(false);
		let lease = { key: runnerKey("D_1", "U_1"), document: "D_1", userId: "U_1" };
		expect(await storage.machines.lease(await testLease(storage), pooled.id, lease, NOW)).toBe(
			true,
		);
		expect(await may(pooled.id, "ai-launch", "D_1", "U_1")).toBe(true);
		expect(await storage.machines.spend(pooled.id, NOW)).toBe(true);
		expect(await may(pooled.id, "ai-launch", "D_1", "U_1")).toBe(false);
	});
});
