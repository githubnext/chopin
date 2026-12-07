import { SQL } from "bun";
import { describe, expect, it } from "bun:test";

import { PostgresStorage } from "./adapter";

let url = process.env.TEST_DATABASE_URL;

const HOUR_MS = 60 * 60_000;

/** A person to refuse, known since yesterday. */
async function person(storage: PostgresStorage): Promise<string> {
	let id = `U_${crypto.randomUUID()}`;
	await storage.users.put({
		id,
		login: id,
		avatarUrl: "",
		now: new Date(Date.now() - 24 * HOUR_MS),
	});
	return id;
}

/**
 * The database's clock, read a little after anything written so far: storage's clock keeps
 * microseconds, and the time read keeps milliseconds.
 */
async function nowAfterWrites(storage: PostgresStorage): Promise<Date> {
	await Bun.sleep(5);
	return storage.now();
}

describe.skipIf(!url)("GitHub refusals kept on the database's clock", () => {
	it("keeps a sign-in stamped ahead of the database's clock at the database's clock, so a refusal of a login GitHub took after it stands", async () => {
		let storage = new PostgresStorage(url!);
		await storage.migrate();
		try {
			let refusals = storage.githubRefusals;
			let id = await person(storage);
			// A process whose clock runs an hour ahead, as a release from before refusals were ordered on
			// the database's clock stamps it, finishes a sign-in during a hand-over.
			await refusals.signedIn(id, new Date(Date.now() + HOUR_MS));
			// GitHub then takes a login of theirs, and refuses it.
			let taken = await nowAfterWrites(storage);
			expect(await refusals.refuse(id, await storage.now(), taken)).toBe(true);
			expect(await refusals.refusedAt(id)).toBeDefined();
		} finally {
			await storage.close();
		}
	});

	it("keeps a confirmation stamped ahead of the database's clock at the database's clock, so a pending refusal asked after it is recorded", async () => {
		let storage = new PostgresStorage(url!);
		await storage.migrate();
		try {
			let refusals = storage.githubRefusals;
			let id = await person(storage);
			// The same process, an hour ahead, records GitHub taking their authorization.
			await refusals.settle(id, new Date(Date.now() + HOUR_MS));
			// Then GitHub doesn't answer a check of theirs.
			let asked = await nowAfterWrites(storage);
			await refusals.pend(id, asked, "github-unanswered");
			expect((await refusals.pending(id))?.since).toEqual(asked);
		} finally {
			await storage.close();
		}
	});

	it("keeps every time it is given ahead of the database's clock at the database's clock, and one no later as given", async () => {
		let storage = new PostgresStorage(url!);
		await storage.migrate();
		try {
			let refusals = storage.githubRefusals;
			let [ahead, past] = [await person(storage), await person(storage)];
			let before = await storage.now();
			let later = new Date(Date.now() + HOUR_MS);
			expect(await refusals.refuse(ahead, later, later)).toBe(true);
			await refusals.pend(past, new Date("2026-01-03T03:00:00.000Z"), "github-unanswered");
			let after = await nowAfterWrites(storage);
			let refusal = await refusals.refusal(ahead);
			for (let time of [refusal.refusedAt, refusal.lastRefusedAt]) {
				expect(time!.getTime()).toBeGreaterThanOrEqual(before.getTime());
				expect(time!.getTime()).toBeLessThanOrEqual(after.getTime());
			}
			expect((await refusals.pending(past))?.since).toEqual(new Date("2026-01-03T03:00:00.000Z"));
		} finally {
			await storage.close();
		}
	});

	it("moves a time already ahead of the database's clock back to it, as one kept before this rule or left ahead by a clock set back", async () => {
		let storage = new PostgresStorage(url!);
		let sql = new SQL(url!);
		await storage.migrate();
		try {
			let refusals = storage.githubRefusals;
			let [person1, person2] = [await person(storage), await person(storage)];
			let ahead = new Date(Date.now() + 3 * HOUR_MS);
			// Rows a release kept ahead before this rule existed: written with the rule switched off.
			await sql.begin(async transaction => {
				await transaction`ALTER TABLE github_refusals DISABLE TRIGGER github_refusals_database_clock`;
				await transaction`
					INSERT INTO github_refusals
						(user_id, refused_at, last_refused_at, signed_in_at, pending_since, pending_cause, confirmed_at)
					VALUES
						(${person1}, NULL, ${ahead}, ${ahead}, ${ahead}, 'github-unanswered', NULL),
						(${person2}, NULL, NULL, NULL, NULL, NULL, ${ahead})
				`;
				await transaction`ALTER TABLE github_refusals ENABLE TRIGGER github_refusals_database_clock`;
			});
			let before = await storage.now();
			expect(await refusals.clampFuture(before)).toBeGreaterThanOrEqual(2);
			let after = await nowAfterWrites(storage);
			let within = (time: Date | undefined) =>
				!!time && time.getTime() >= before.getTime() - 1_000 && time.getTime() <= after.getTime();
			expect(within(await refusals.lastRefusedAt(person1))).toBe(true);
			expect(within((await refusals.pending(person1))?.since)).toBe(true);
			// Moved back, their sign-in is no later than a refusal recorded from now on.
			expect(await refusals.refuse(person1, after, after)).toBe(true);
			// Nor is GitHub taking a token of theirs later than a pending refusal begun from now on.
			await refusals.pend(person2, after, "github-unanswered");
			expect((await refusals.pending(person2))?.since).toEqual(after);
		} finally {
			await sql.close();
			await storage.close();
		}
	});

	it("never moves a kept time back on an ordinary write, so a cutoff a clock set back left ahead stands until it is repaired", async () => {
		let storage = new PostgresStorage(url!);
		let sql = new SQL(url!);
		await storage.migrate();
		try {
			let refusals = storage.githubRefusals;
			let id = await person(storage);
			// GitHub last refused them at a time the database's clock, set back an hour since, reads as
			// ahead: written with the rule switched off, as storage kept it before the clock moved.
			let cutoff = new Date(Date.now() + HOUR_MS);
			await sql.begin(async transaction => {
				await transaction`ALTER TABLE github_refusals DISABLE TRIGGER github_refusals_database_clock`;
				await transaction`
					INSERT INTO github_refusals (user_id, refused_at, last_refused_at, signed_in_at)
					VALUES (${id}, NULL, ${cutoff}, NULL)
				`;
				await transaction`ALTER TABLE github_refusals ENABLE TRIGGER github_refusals_database_clock`;
			});
			// A sign-in, which keeps the cutoff as it was, and a refusal, which keeps the later of it and
			// its own time, leave it where it was.
			await refusals.signedIn(id, await storage.now());
			expect(await refusals.lastRefusedAt(id)).toEqual(cutoff);
			let now = await nowAfterWrites(storage);
			expect(await refusals.refuse(id, now, now)).toBe(true);
			expect(await refusals.lastRefusedAt(id)).toEqual(cutoff);
			// A time given later still is kept no later than the cutoff already kept.
			await refusals.refuse(id, new Date(cutoff.getTime() + HOUR_MS), now);
			expect(await refusals.lastRefusedAt(id)).toEqual(cutoff);
		} finally {
			await sql.close();
			await storage.close();
		}
	});

	it("keeps the cutoff of a row refused before last_refused_at existed, which a sign-in or refusal copies there", async () => {
		let storage = new PostgresStorage(url!);
		let sql = new SQL(url!);
		await storage.migrate();
		try {
			let refusals = storage.githubRefusals;
			let [signedIn, refused] = [await person(storage), await person(storage)];
			// Refused before last_refused_at existed, at a time a database clock set back since reads as
			// ahead: the cutoff is in refused_at alone.
			let cutoff = new Date(Date.now() + HOUR_MS);
			await sql.begin(async transaction => {
				await transaction`ALTER TABLE github_refusals DISABLE TRIGGER github_refusals_database_clock`;
				await transaction`
					INSERT INTO github_refusals (user_id, refused_at, last_refused_at)
					VALUES (${signedIn}, ${cutoff}, NULL), (${refused}, ${cutoff}, NULL)
				`;
				await transaction`ALTER TABLE github_refusals ENABLE TRIGGER github_refusals_database_clock`;
			});
			expect(await refusals.lastRefusedAt(signedIn)).toEqual(cutoff);
			await refusals.signedIn(signedIn, await storage.now());
			expect(await refusals.lastRefusedAt(signedIn)).toEqual(cutoff);
			let now = await nowAfterWrites(storage);
			await refusals.refuse(refused, now, now);
			expect(await refusals.lastRefusedAt(refused)).toEqual(cutoff);
		} finally {
			await sql.close();
			await storage.close();
		}
	});
});
