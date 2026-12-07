import { createHash } from "node:crypto";

import { describe, expect, test } from "bun:test";

import { contractId, openedStorage, testLease } from "./contract-support";
import { StorageError } from "./errors";

import type { StorageFactory } from "./contract-support";
import type { CopilotAnswerRecord } from "./model";

const AT = new Date("2026-01-03T03:04:05.000Z");
const LATER = new Date("2026-01-03T03:34:05.000Z");

const MODELS = {
	list: { data: [{ id: "gpt-6", capabilities: { type: "chat" } }] },
	baseUrl: "https://api.githubcopilot.com",
};

/** A key as answers are kept by: a SHA-256 in hex, unique to each test. */
function key(): string {
	return createHash("sha256").update(contractId("copilot-answer")).digest("hex");
}

export function copilotAnswerContract(name: string, factory: StorageFactory) {
	describe(`${name} Copilot answers`, () => {
		test("keeps one answer per key, replaced whole, with the model list only where it has one", async () => {
			let storage = await openedStorage(factory);
			try {
				let lease = await testLease(storage);
				let mona = key();
				let hubot = key();
				expect(await storage.copilotAnswers.get(mona)).toBeUndefined();
				let access: CopilotAnswerRecord = {
					key: mona,
					access: "access",
					models: MODELS,
					answeredAt: AT,
					expiresAt: LATER,
				};
				await storage.copilotAnswers.put(lease, access);
				await storage.copilotAnswers.put(lease, {
					key: hubot,
					access: "none",
					answeredAt: AT,
					expiresAt: LATER,
				});
				expect(await storage.copilotAnswers.get(mona)).toEqual(access);
				expect(await storage.copilotAnswers.get(hubot)).toEqual({
					key: hubot,
					access: "none",
					answeredAt: AT,
					expiresAt: LATER,
				});

				let later = new Date(LATER.getTime() + 60_000);
				await storage.copilotAnswers.put(lease, {
					key: mona,
					access: "none",
					answeredAt: LATER,
					expiresAt: later,
				});
				expect(await storage.copilotAnswers.get(mona)).toEqual({
					key: mona,
					access: "none",
					answeredAt: LATER,
					expiresAt: later,
				});

				await storage.copilotAnswers.delete(lease, mona);
				expect(await storage.copilotAnswers.get(mona)).toBeUndefined();
				expect((await storage.copilotAnswers.get(hubot))?.access).toBe("none");
			} finally {
				await storage.close();
			}
		});

		test("says an answer is still relied on only until its expiry, and how long it has left, at a time given or by storage's own clock", async () => {
			let storage = await openedStorage(factory);
			try {
				let lease = await testLease(storage);
				let ahead = key();
				let lapsed = key();
				let soon = new Date(Date.now() + 60 * 60_000);
				let past = new Date(Date.now() - 60 * 60_000);
				let lasting: CopilotAnswerRecord = {
					key: ahead,
					access: "access",
					answeredAt: AT,
					expiresAt: soon,
				};
				await storage.copilotAnswers.put(lease, lasting);
				await storage.copilotAnswers.put(lease, {
					key: lapsed,
					access: "access",
					answeredAt: AT,
					expiresAt: past,
				});
				// By storage's own clock, where no time is given.
				let found = await storage.copilotAnswers.lasting(ahead);
				expect(found?.answer).toEqual(lasting);
				expect(found!.left).toBeGreaterThan(59 * 60_000);
				expect(found!.left).toBeLessThanOrEqual(60 * 60_000);
				expect(await storage.copilotAnswers.lasting(lapsed)).toBeUndefined();
				// At the time given, however far it is from storage's clock.
				let then = await storage.copilotAnswers.lasting(lapsed, new Date(past.getTime() - 1_000));
				expect([then?.answer.key, then?.left]).toEqual([lapsed, 1_000]);
				expect(await storage.copilotAnswers.lasting(ahead, soon)).toBeUndefined();
				// Lapsed or not, it is still read whole.
				expect((await storage.copilotAnswers.get(lapsed))?.expiresAt).toEqual(past);
				expect(await storage.copilotAnswers.lasting(key())).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		test("dates an answer's expiry itself, from now by its own clock, when told how long it lasts, and never past the expiry the writer gave", async () => {
			let storage = await openedStorage(factory);
			try {
				let lease = await testLease(storage);
				let kept = key();
				// The writer's own idea of the expiry, an hour off, gives way to storage's.
				await storage.copilotAnswers.put(lease, {
					key: kept,
					access: "access",
					answeredAt: AT,
					expiresAt: new Date(Date.now() + 2 * 60 * 60_000),
				}, 10 * 60_000);
				let found = await storage.copilotAnswers.lasting(kept);
				expect(found!.left).toBeGreaterThan(9 * 60_000);
				expect(found!.left).toBeLessThanOrEqual(10 * 60_000);
				expect(found!.answer.answeredAt).toEqual(AT);
				// A write that went out later than it was made keeps the writer's own expiry.
				let sooner = new Date(Date.now() + 5 * 60_000);
				await storage.copilotAnswers.put(lease, {
					key: kept,
					access: "access",
					answeredAt: AT,
					expiresAt: sooner,
				}, 10 * 60_000);
				expect((await storage.copilotAnswers.get(kept))?.expiresAt).toEqual(sooner);
			} finally {
				await storage.close();
			}
		});

		test("removes only the answers relied on until before a time", async () => {
			let storage = await openedStorage(factory);
			try {
				let lease = await testLease(storage);
				let old = key();
				let current = key();
				await storage.copilotAnswers.put(lease, {
					key: old,
					access: "access",
					answeredAt: AT,
					expiresAt: AT,
				});
				await storage.copilotAnswers.put(lease, {
					key: current,
					access: "access",
					answeredAt: AT,
					expiresAt: LATER,
				});
				expect(await storage.copilotAnswers.deleteExpired(LATER)).toBeGreaterThanOrEqual(1);
				expect(await storage.copilotAnswers.get(old)).toBeUndefined();
				expect((await storage.copilotAnswers.get(current))?.expiresAt).toEqual(LATER);
			} finally {
				await storage.close();
			}
		});

		test("refuses a writer that lost the lease", async () => {
			let storage = await openedStorage(factory);
			try {
				let lease = await testLease(storage);
				let kept = key();
				let answer: CopilotAnswerRecord = {
					key: kept,
					access: "access",
					answeredAt: AT,
					expiresAt: LATER,
				};
				await storage.copilotAnswers.put(lease, answer);
				await storage.leases.release(lease);
				for (
					let write of [
						() => storage.copilotAnswers.put(lease, { ...answer, key: key() }),
						() => storage.copilotAnswers.delete(lease, kept),
					]
				) {
					let error = await write().then(() => undefined, err => err);
					expect(error).toBeInstanceOf(StorageError);
				}
				expect(await storage.copilotAnswers.get(kept)).toEqual(answer);
			} finally {
				await storage.close();
			}
		});
	});
}
