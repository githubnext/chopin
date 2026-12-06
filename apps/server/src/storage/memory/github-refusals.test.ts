import { expect, test } from "bun:test";

import { MemoryStorage } from "./adapter";

const SIGNED_IN = new Date("2026-01-03T03:00:00.000Z");
const AT = new Date("2026-01-03T03:04:05.000Z");

// Storage kept in one process has no clock of its own: it keeps every time its callers, on that
// process's clock, give it, and moves any later than the clock it is given back to it.
test("moves every time it keeps later than its own clock back to it, and none that isn't later", async () => {
	let storage = new MemoryStorage();
	await storage.migrate();
	try {
		let refusals = storage.githubRefusals;
		// Three hours ahead of now, and a few milliseconds on from there.
		let base = Date.now() + 3 * 60 * 60_000;
		let ahead = (ms = 0) => new Date(base + ms);
		let [person, confirmed, past] = [1, 2, 3].map(() => `U_${crypto.randomUUID()}`);
		for (let id of [person, confirmed, past]) {
			await storage.users.put({ id, login: id, avatarUrl: "", now: SIGNED_IN });
		}
		// Recorded hours ahead, on the clock of a process that ran ahead: a refusal lifted by a sign-in, a
		// pending refusal after it, and GitHub taking a token of theirs.
		expect(await refusals.refuse(person, ahead(), ahead())).toBe(true);
		await refusals.signedIn(person, ahead(1));
		await refusals.pend(person, ahead(2), "github-unanswered");
		await refusals.settle(person, ahead(1));
		await refusals.settle(confirmed, ahead());
		expect(await refusals.refuse(past, AT, SIGNED_IN)).toBe(true);
		let before = new Date();
		expect(await refusals.clampFuture(before)).toBeGreaterThanOrEqual(2);
		let after = new Date(Date.now() + 1);
		let within = (time: Date | undefined) =>
			!!time && time.getTime() >= before.getTime() - 1_000 && time.getTime() <= after.getTime();
		expect(within(await refusals.lastRefusedAt(person))).toBe(true);
		expect(within((await refusals.pending(person))?.since)).toBe(true);
		// Their sign-in, moved back, is no later than a refusal recorded from now on.
		let next = after;
		expect(await refusals.refuse(person, next, next)).toBe(true);
		// Nor is GitHub taking a token of theirs later than a pending refusal begun from now on.
		await refusals.pend(confirmed, next, "github-unanswered");
		expect((await refusals.pending(confirmed))?.since).toEqual(next);
		// A time no later than its clock stays as it was.
		expect(await refusals.refusal(past)).toEqual({ refusedAt: AT, lastRefusedAt: AT });
		// Again, later, it moves none of theirs.
		await Bun.sleep(2);
		await refusals.clampFuture(new Date());
		expect(await refusals.refusal(person)).toEqual({ refusedAt: next, lastRefusedAt: next });
	} finally {
		await storage.close();
	}
});
