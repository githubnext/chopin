import { describe, expect, test } from "bun:test";

import { MemoryStorage } from "../storage/memory/adapter";
import { DocumentHistory, VERSION_IDLE_MS, VERSION_SPAN_MS, VERSION_WRITE_MS } from "./history";

import type { DocumentTarget } from "../plan/service";

async function storage() {
	let storage = new MemoryStorage();
	let now = new Date("2026-10-14T10:00:00.000Z");
	for (let login of ["mona", "hubot", "lin"]) {
		await storage.users.put({ id: `U_${login}`, login, avatarUrl: "", now });
	}
	await storage.channels.create({
		id: "channel",
		repositoryId: "R_score",
		repositoryOwner: "octo-org",
		repositoryName: "score",
		title: "Release plan",
		createdBy: "U_mona",
		now,
	});
	return storage;
}

/** History whose clock and timers the test moves by hand. */
async function history() {
	let store = await storage();
	let now = new Date("2026-10-14T10:00:00.000Z");
	let timers: Array<{ at: number; action: () => void }> = [];
	let elapsed = 0;
	let history = new DocumentHistory(store, () => now, {
		after: (ms, action) => {
			let timer = { at: elapsed + ms, action };
			timers.push(timer);
			return () => {
				timers = timers.filter(item => item !== timer);
			};
		},
	});
	let writes = 0;
	let record = store.versions.record.bind(store.versions);
	store.versions.record = input => {
		writes++;
		return record(input);
	};
	let revision = 0;
	return {
		store,
		history,
		writes: () => writes,
		/** A change by `author` (Chopin's own without one), recorded but not awaited. */
		edit(author?: string, extra: Partial<DocumentTarget> = {}) {
			revision++;
			return history.record({
				channelId: "channel",
				revision,
				source: `# Plan ${revision}\n`,
				sourceHash: `hash-${revision}`,
				...(author ? { author } : {}),
				...extra,
			});
		},
		/** Moves both clocks on by `ms`, running the timers that come due. */
		async pass(ms: number) {
			now = new Date(now.getTime() + ms);
			elapsed += ms;
			for (let due = timers.filter(timer => timer.at <= elapsed); due.length > 0;) {
				timers = timers.filter(timer => !due.includes(timer));
				for (let timer of due) timer.action();
				due = timers.filter(timer => timer.at <= elapsed);
			}
			// The memory store answers at once; its writes settle within a few turns.
			for (let turn = 0; turn < 5; turn++) await Bun.sleep(0);
		},
		versions: async () =>
			(await store.versions.list("channel", 100)).map(version => ({
				revision: version.revision,
				authors: version.authors.map(author => author.login),
			})),
	};
}

describe("document history", () => {
	test("keeps people editing together in one session, and Chopin's own edits apart", async () => {
		let h = await history();
		await h.edit("U_mona");
		void h.edit("U_hubot");
		void h.edit("U_mona");
		void h.edit("U_hubot");
		await h.pass(VERSION_WRITE_MS);
		void h.edit();
		await h.pass(VERSION_WRITE_MS);
		void h.edit("U_lin");
		await h.history.flush();

		expect(await h.versions()).toEqual([
			{ revision: 6, authors: ["lin"] },
			{ revision: 5, authors: [] },
			{ revision: 4, authors: ["mona", "hubot"] },
		]);
	});

	test("writes the first change at once and the rest of a burst at most every 30 seconds", async () => {
		let h = await history();
		await h.edit("U_mona");
		expect(h.writes()).toBe(1);
		// Two people typing a word a second each for a minute.
		for (let second = 0; second < 60; second++) {
			void h.edit("U_mona");
			void h.edit("U_hubot");
			await h.pass(1_000);
		}
		expect(h.writes()).toBe(3);
		expect(await h.versions()).toEqual([{ revision: 121, authors: ["mona", "hubot"] }]);
	});

	test("starts a session after a pause and once a session has lasted ten minutes", async () => {
		let h = await history();
		await h.edit("U_mona");
		await h.pass(VERSION_IDLE_MS + 1);
		await h.edit("U_mona");
		// Editing on without a pause, a minute at a time.
		for (let minute = 1; minute <= 10; minute++) {
			await h.pass(60_000);
			void h.edit("U_hubot");
		}
		await h.pass(VERSION_WRITE_MS);
		let versions = await h.versions();
		expect(versions.map(version => version.revision)).toEqual([12, 11, 1]);
		expect(versions[1]!.authors).toEqual(["mona", "hubot"]);
		expect(VERSION_SPAN_MS).toBe(10 * 60_000);
	});

	test("writes what came before a restore first, and the restore as a session of its own", async () => {
		let h = await history();
		await h.edit("U_mona");
		void h.edit("U_mona");
		let restored = h.edit("U_hubot", { newSession: true });
		await restored;
		void h.edit("U_hubot");
		await h.history.flush();

		expect(await h.versions()).toEqual([
			{ revision: 4, authors: ["hubot"] },
			{ revision: 2, authors: ["mona"] },
		]);
	});

	test("writes every change it holds when flushed, as at a restart", async () => {
		let h = await history();
		await h.edit("U_mona");
		let held = h.edit("U_hubot");
		expect(h.writes()).toBe(1);
		await h.history.flush();
		await held;
		expect(h.writes()).toBe(2);
		expect(await h.versions()).toEqual([{ revision: 2, authors: ["mona", "hubot"] }]);
	});

	test("never takes a document's history back to an earlier revision", async () => {
		let h = await history();
		await h.history.record({
			channelId: "channel",
			revision: 7,
			source: "# Plan 7\n",
			sourceHash: "hash-7",
			author: "U_mona",
		});
		// A writer that handed the document over records late.
		await h.pass(VERSION_WRITE_MS);
		await h.history.record({
			channelId: "channel",
			revision: 6,
			source: "# Plan 6\n",
			sourceHash: "hash-6",
			author: "U_hubot",
		});
		await h.history.flush();
		expect(await h.versions()).toEqual([{ revision: 7, authors: ["mona"] }]);
	});

	test("writes what people held before Chopin's own change, then Chopin's apart, within one spell", async () => {
		let h = await history();
		await h.edit("U_mona");
		void h.edit("U_hubot");
		void h.edit("U_mona");
		// Chopin's change comes while people's are still held.
		void h.edit();
		await h.pass(VERSION_WRITE_MS);
		expect(await h.versions()).toEqual([
			{ revision: 4, authors: [] },
			{ revision: 3, authors: ["mona", "hubot"] },
		]);
	});

	test("writes the first change after a flush at once", async () => {
		let h = await history();
		await h.edit("U_mona");
		void h.edit("U_hubot");
		await h.history.flush();
		expect(h.writes()).toBe(2);
		await h.edit("U_mona");
		expect(h.writes()).toBe(3);
	});

	test("writes one document's history in order, and a flush waits for every write", async () => {
		let store = await storage();
		let started: number[] = [];
		let finished: number[] = [];
		let held = new Map<number, PromiseWithResolvers<void>>();
		let record = store.versions.record.bind(store.versions);
		store.versions.record = async input => {
			started.push(input.revision);
			let gate = held.get(input.revision);
			if (gate) await gate.promise;
			let written = await record(input);
			finished.push(input.revision);
			return written;
		};
		let history = new DocumentHistory(store, () => new Date("2026-10-14T10:00:00.000Z"));
		let target = (revision: number, newSession = false) => ({
			channelId: "channel",
			revision,
			source: `# Plan ${revision}\n`,
			sourceHash: `hash-${revision}`,
			author: "U_mona",
			...(newSession ? { newSession: true } : {}),
		});
		held.set(1, Promise.withResolvers());
		held.set(2, Promise.withResolvers());
		void history.record(target(1));
		// Two restores, each written at once after what came before.
		void history.record(target(2, true));
		let flushed = false;
		let flushing = history.flush().then(() => flushed = true);
		await Bun.sleep(5);
		expect(started).toEqual([1]);
		held.get(1)!.resolve();
		await Bun.sleep(5);
		expect(started).toEqual([1, 2]);
		void history.record(target(3, true));
		await Bun.sleep(5);
		expect(started).toEqual([1, 2]);
		expect(flushed).toBe(false);
		held.get(2)!.resolve();
		await flushing;
		await history.flush();
		expect(finished).toEqual([1, 2, 3]);
	});

	test("logs rather than throws when a version cannot be recorded", async () => {
		let store = await storage();
		let history = new DocumentHistory(store);
		await history.record({
			channelId: "missing",
			revision: 1,
			source: "# Plan\n",
			sourceHash: "hash",
		});
		await history.flush();
	});
});
