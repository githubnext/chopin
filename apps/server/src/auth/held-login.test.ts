import { describe, expect, it, spyOn } from "bun:test";

import { MemoryStorage } from "../storage/memory/adapter";
import {
	payerWork,
	plannerWork,
	REST_QUIET_MS,
	Sessions,
	signedOutSince,
	signOutGeneration,
} from "./session";

import { GitHubError, GitHubTokenError } from "../github/client";
import { StorageError } from "../storage/errors";
import { testLease } from "../storage/contract-support";

import type { GitHubTokenGrant } from "../github/client";
import type { SessionEnd } from "./session";
import type { StorageAdapter } from "../storage/port";

let persistence = {
	key: new Uint8Array(32).fill(7),
	origin: "https://chopin.test",
	clientId: "test-app",
};
let grant: GitHubTokenGrant = {
	accessToken: "ghu_held_secret",
	accessExpiresIn: 28_800,
	refreshToken: "ghr_held_secret",
	refreshExpiresIn: 15_897_600,
};
let planning = plannerWork("D_planning");
let other = plannerWork("D_other");
/** The Planner's turn running when its person signs out. */
let turn = { session: "S_planner", turn: "T_1" };
/** The document's Planner's own work, as its turns' calls ask for it. */
let document = { document: "D_planning" };

async function fixture() {
	let storage = new MemoryStorage();
	let now = new Date("2026-08-13T12:00:00.000Z");
	let clock = () => now;
	await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
	let revoked: string[] = [];
	let ended: { id: string; ended?: SessionEnd }[] = [];
	let signedOut: { id: string; works: readonly string[] }[] = [];
	let options = (extra: Partial<ConstructorParameters<typeof Sessions>[3]> = {}) => ({
		persistence,
		revokeToken: async (token: string) => {
			revoked.push(token);
		},
		onRevoked: async (id: string, end?: SessionEnd) => {
			ended.push({ id, ...(end ? { ended: end } : {}) });
		},
		onSignedOut: async (id: string, works: readonly string[]) => {
			signedOut.push({ id, works });
		},
		...extra,
	});
	let sessions = new Sessions(storage, true, clock, options());
	let issued = await sessions.issue("U_test", grant);
	let cookie = issued.cookie.split(";", 1)[0]!;
	let request = new Request(`${persistence.origin}/api/session`, { headers: { cookie } });
	return {
		storage,
		sessions,
		issued,
		request,
		clock,
		options,
		revoked,
		ended,
		signedOut,
		advance: (ms: number) => {
			now = new Date(now.getTime() + ms);
		},
	};
}

describe("a sign-out with a Planner turn resting on the login", () => {
	it("keeps the login, without its cookie, for that turn alone", async () => {
		let { storage, sessions, issued, request, clock, revoked, ended, signedOut } = await fixture();
		expect(await sessions.rest(issued.id, planning, turn)).toBe(true);
		expect(await sessions.revoke(request)).toBe(issued.id);
		expect(sessions.held(issued.id)).toBe(true);
		expect(signedOut).toEqual([{ id: issued.id, works: [planning] }]);
		expect(ended).toEqual([]);
		// No browser reaches it, and nothing new finds it.
		expect(await sessions.authenticate(request)).toBeUndefined();
		expect(await sessions.forUser("U_test")).toBeUndefined();
		expect(sessions.signedIn("U_test")).toBe(false);
		expect(await sessions.rest(issued.id, other, { session: "S_other", turn: "T_9" })).toBe(false);
		expect(await sessions.forWork("U_test", { document: "D_other" })).toBeUndefined();
		// The turn resting on it renews through it, with the token GitHub still takes.
		expect((await sessions.forWork("U_test", document))?.access.token).toBe(grant.accessToken);
		expect((await storage.sessions.get(issued.id, clock()))?.signedOutAt).toEqual(clock());
		await sessions.revocations();
		expect(revoked).toEqual([]);
		// A second sign-out with the same cookie changes nothing.
		expect(await sessions.revoke(request)).toBe(issued.id);
		expect(signedOut).toHaveLength(1);
	});

	it("keeps the login for its turn on a process that stops renewing while it renews, as storage keeps that rest", async () => {
		let { sessions, issued, request, storage, clock, options, advance } = await fixture();
		expect(await sessions.rest(issued.id, planning, turn)).toBe(true);
		expect(await sessions.revoke(request)).toBe(issued.id);
		let asked = 0;
		// Another process holds the held login, and starts draining as its renewal begins.
		let draining: Sessions = new Sessions(
			storage,
			true,
			clock,
			options({
				refresh: async () => {
					asked++;
					return grant;
				},
				beforeRefresh: async () => draining.stopRefreshing(),
			}),
		);
		expect(await draining.restoreSealed()).toBe(1);
		advance(grant.accessExpiresIn * 1_000 - 60_000);
		// The turn resting on the login goes on with the token it has; GitHub is asked nothing.
		expect((await draining.forWork("U_test", document))?.access.token).toBe(grant.accessToken);
		expect(asked).toBe(0);
		expect(await draining.authenticate(request)).toBeUndefined();
	});

	it("learns a sign-out the next writer stored: no browser and no new work, only the turn that rests on it", async () => {
		let { storage, issued, request, clock, options } = await fixture();
		let writing = true;
		let leaving = new Sessions(storage, true, clock, options({ writer: () => writing }));
		expect(await leaving.restoreSealed()).toBe(1);
		expect(await leaving.rest(issued.id, planning, turn)).toBe(true);
		// The process stops; the next writer signs the login out, keeping it for the resting turn.
		writing = false;
		leaving.stopRefreshing();
		let taking = new Sessions(storage, true, clock, options());
		expect(await taking.restoreSealed()).toBe(1);
		expect(await taking.revoke(request)).toBe(issued.id);
		expect((await storage.sessions.get(issued.id, clock()))?.signedOutAt).toEqual(clock());
		// The leaving process learns it from storage: no browser, no grant, no other work.
		expect(await leaving.authenticate(request)).toBeUndefined();
		expect(await leaving.forUser("U_test")).toBeUndefined();
		expect(await leaving.forWork("U_test", { document: "D_other" })).toBeUndefined();
		expect(await leaving.resolve(issued.id)).toBeUndefined();
		// The turn resting on it goes on with its token.
		expect((await leaving.forWork("U_test", document))?.access.token).toBe(grant.accessToken);
	});

	it("serves each turn only while storage keeps that very rest, not another one on the same login", async () => {
		let { storage, issued, request, clock, options } = await fixture();
		let writing = true;
		let leaving = new Sessions(storage, true, clock, options({ writer: () => writing }));
		expect(await leaving.restoreSealed()).toBe(1);
		expect(await leaving.rest(issued.id, planning, turn)).toBe(true);
		expect(await leaving.rest(issued.id, other, { session: "S_other", turn: "T_9" })).toBe(true);
		writing = false;
		leaving.stopRefreshing();
		let taking = new Sessions(storage, true, clock, options());
		expect(await taking.restoreSealed()).toBe(1);
		expect(await taking.revoke(request)).toBe(issued.id);
		// While storage keeps both rests, each turn is served.
		expect((await leaving.forWork("U_test", document))?.access.token).toBe(grant.accessToken);
		expect(
			(await leaving.forWork("U_test", { document: "D_other", session: "S_other" }))?.access.token,
		)
			.toBe(grant.accessToken);
		// The planning turn ends: storage keeps only the other one's rest.
		let kept = (await storage.sessions.get(issued.id, clock()))!;
		let ended = kept.rests!.find(rest => rest.work === planning)!;
		// Another rest remains, so the login stays (false: nothing deleted).
		expect(await storage.sessions.unrest(issued.id, ended.restId)).toBe(false);
		expect((await storage.sessions.get(issued.id, clock()))!.rests!.map(rest => rest.work)).toEqual(
			[other],
		);
		expect(await leaving.forWork("U_test", document)).toBeUndefined();
		expect(
			(await leaving.forWork("U_test", { document: "D_other", session: "S_other" }))?.access.token,
		)
			.toBe(grant.accessToken);
	});

	it("serves a turn nothing when this process stops being the writer while renewing and storage removed that turn's rest", async () => {
		let { storage, issued, request, clock, options, advance } = await fixture();
		let writing = true;
		let ended = "";
		let renewing: Sessions = new Sessions(
			storage,
			true,
			clock,
			options({
				writer: () => writing,
				refresh: async () => grant,
				// The next writer takes over while this one renews, and the planning turn's rest ends.
				beforeRefresh: async () => {
					writing = false;
					await storage.sessions.unrest(issued.id, ended);
				},
			}),
		);
		expect(await renewing.restoreSealed()).toBe(1);
		expect(await renewing.rest(issued.id, planning, turn)).toBe(true);
		expect(await renewing.rest(issued.id, other, { session: "S_other", turn: "T_9" })).toBe(true);
		expect(await renewing.revoke(request)).toBe(issued.id);
		ended =
			(await storage.sessions.get(issued.id, clock()))!.rests!.find(rest => rest.work === planning)!
				.restId;
		advance(grant.accessExpiresIn * 1_000 - 60_000);
		expect(await renewing.forWork("U_test", document)).toBeUndefined();
		expect(
			(await renewing.forWork("U_test", { document: "D_other", session: "S_other" }))?.access.token,
		)
			.toBe(grant.accessToken);
	});

	it("changes nothing on a second sign-out at a process that hasn't opened the held login", async () => {
		let { sessions, storage, issued, request, clock, options } = await fixture();
		expect(await sessions.rest(issued.id, planning, turn)).toBe(true);
		expect(await sessions.revoke(request)).toBe(issued.id);
		// Another process, which never opened the login (as when Key Vault couldn't when it started).
		let other = new Sessions(storage, true, clock, options());
		expect(await other.revoke(request)).toBe(issued.id);
		let kept = await storage.sessions.get(issued.id, clock());
		expect(kept?.signedOutAt).toEqual(clock());
		expect(kept?.rests?.map(rest => rest.work)).toEqual([planning]);
	});

	it("deletes the login, and revokes its token at GitHub, once its turn has been seen not running for the quiet time", async () => {
		let { storage, sessions, issued, request, clock, advance, revoked, ended } = await fixture();
		await sessions.rest(issued.id, planning, turn);
		await sessions.revoke(request);
		let running = true;
		await sessions.sweep(() => running);
		running = false;
		await sessions.sweep(() => running);
		advance(REST_QUIET_MS - 1);
		await sessions.sweep(() => running);
		expect(sessions.held(issued.id)).toBe(true);
		// Seen running again: its quiet time starts over.
		running = true;
		await sessions.sweep(() => running);
		running = false;
		await sessions.sweep(() => running);
		advance(REST_QUIET_MS - 1);
		await sessions.sweep(() => running);
		expect(await storage.sessions.get(issued.id, clock())).toBeDefined();
		advance(1);
		await sessions.sweep(() => running);
		expect(sessions.held(issued.id)).toBe(false);
		expect(await storage.sessions.get(issued.id, clock())).toBeUndefined();
		expect(await sessions.forWork("U_test", document)).toBeUndefined();
		expect(ended).toEqual([{ id: issued.id, ended: { userId: "U_test" } }]);
		await sessions.revocations();
		expect(revoked).toEqual([grant.accessToken]);
	});

	it("never removes a newer turn's rest on the strength of an older look", async () => {
		let { storage, sessions, issued, request, advance } = await fixture();
		await sessions.rest(issued.id, planning, turn);
		await sessions.sweep(() => false);
		advance(REST_QUIET_MS);
		// The next turn of the same Planner rests on the login while the removal is on its way.
		let unrest = storage.sessions.unrest.bind(storage.sessions);
		storage.sessions.unrest = async (id, restId, lease) => {
			expect(await sessions.rest(issued.id, planning, { ...turn, turn: "T_2" })).toBe(true);
			return unrest(id, restId, lease);
		};
		await sessions.sweep(() => false);
		storage.sessions.unrest = unrest;
		expect(await sessions.revoke(request)).toBe(issued.id);
		expect(sessions.held(issued.id)).toBe(true);
		expect(await sessions.forWork("U_test", document)).toBeDefined();
	});

	it("comes back held after a restart, its quiet time counted from the new process's own first look", async () => {
		let { storage, issued, request, clock, advance, options } = await fixture();
		let leaving = new Sessions(storage, true, clock, options());
		expect(await leaving.restoreSealed()).toBe(1);
		await leaving.rest(issued.id, planning, turn);
		await leaving.revoke(request);
		// Long after, a deploy: the next process restores it held, with what rests on it.
		advance(10 * REST_QUIET_MS);
		let taking = new Sessions(storage, true, clock, options());
		expect(await taking.restoreSealed()).toBe(1);
		expect(taking.held(issued.id)).toBe(true);
		expect(await taking.authenticate(request)).toBeUndefined();
		expect(await taking.forUser("U_test")).toBeUndefined();
		expect((await taking.forWork("U_test", document))?.access.token).toBe(grant.accessToken);
		await taking.sweep(() => false);
		expect(taking.held(issued.id)).toBe(true);
		advance(REST_QUIET_MS);
		await taking.sweep(() => false);
		expect(taking.held(issued.id)).toBe(false);
		expect(await storage.sessions.get(issued.id, clock())).toBeUndefined();
	});

	it("moves to the person's next turn on another live login, and the signed-out one goes", async () => {
		let { storage, sessions, issued, request, clock } = await fixture();
		await sessions.rest(issued.id, planning, turn);
		let second = await sessions.issue("U_test", { ...grant, accessToken: "ghu_second" });
		await sessions.revoke(request);
		expect(sessions.held(issued.id)).toBe(true);
		// Its next turn runs on the login they still have: the signed-out one is left with nothing.
		expect(await sessions.rest(second.id, planning, { ...turn, turn: "T_2" })).toBe(true);
		expect(sessions.held(issued.id)).toBe(false);
		expect(await storage.sessions.get(issued.id, clock())).toBeUndefined();
		expect((await sessions.forWork("U_test", document))?.session.id).toBe(second.id);
	});
});

describe("what a held login serves", () => {
	it("only the agent session whose turn rests on it, and only while that very turn runs", async () => {
		let { storage, issued, request, clock, options } = await fixture();
		let running = true;
		let sessions = new Sessions(storage, true, clock, options({ workRunning: () => running }));
		expect(await sessions.restoreSealed()).toBe(1);
		await sessions.rest(issued.id, planning, turn);
		await sessions.revoke(request);
		let session = (id: string) => ({ ...document, session: id });
		expect((await sessions.forWork("U_test", session("S_planner")))?.session.id).toBe(issued.id);
		// Another launch for the same person and document, as of another session, gets nothing.
		expect(await sessions.forWork("U_test", session("S_other"))).toBeUndefined();
		expect(await sessions.forWork("U_test", { document: "D_other", session: "S_planner" }))
			.toBeUndefined();
		// Once its turn has ended and its files are saved, not even its own session's calls.
		running = false;
		expect(await sessions.forWork("U_test", session("S_planner"))).toBeUndefined();
		expect(await sessions.forWork("U_test", document)).toBeUndefined();
	});

	it("no GitHub call for the work it was handed to once that turn stops running, though its rest stays", async () => {
		let { storage, issued, request, clock, options } = await fixture();
		let running = true;
		let sessions = new Sessions(storage, true, clock, options({ workRunning: () => running }));
		expect(await sessions.restoreSealed()).toBe(1);
		await sessions.rest(issued.id, planning, turn);
		await sessions.revoke(request);
		let served = await sessions.forWork("U_test", { ...document, session: "S_planner" });
		let sent: string[] = [];
		let call = async (token: string) => {
			sent.push(token);
			return token;
		};
		expect((await sessions.use(served!, call)).value).toBe(grant.accessToken);
		// Its turn ends; its rest stays in storage until the quiet time has passed.
		running = false;
		await expect(sessions.use(served!, call)).rejects.toMatchObject({ status: 401 });
		expect(await sessions.forWork("U_test", { ...document, session: "S_planner" })).toBeUndefined();
		expect(sent).toEqual([grant.accessToken]);
	});

	it("nothing, once its turn ends or lets go of it while the held login is resolved", async () => {
		for (let how of ["ends", "moves"] as const) {
			let { storage, issued, request, clock, options } = await fixture();
			let running = true;
			let checking = false;
			let entered = Promise.withResolvers<void>();
			let gate = Promise.withResolvers<void>();
			let sessions = new Sessions(
				storage,
				true,
				clock,
				options({
					workRunning: () => running,
					authorize: async () => {
						if (checking) {
							entered.resolve();
							await gate.promise;
						}
						return true;
					},
				}),
			);
			expect(await sessions.restoreSealed()).toBe(1);
			let other = await sessions.issue("U_test", { ...grant, accessToken: "ghu_other" });
			await sessions.rest(issued.id, planning, turn);
			await sessions.revoke(request);
			await sessions.end(other.id);
			checking = true;
			let asked = sessions.forWork("U_test", { ...document, session: "S_planner" });
			await entered.promise;
			checking = false;
			if (how === "ends") running = false;
			else {
				let again = await sessions.issue("U_test", { ...grant, accessToken: "ghu_again" });
				expect(await sessions.rest(again.id, planning, { ...turn, turn: "T_2" })).toBe(true);
				await sessions.end(again.id);
			}
			gate.resolve();
			expect({ how, served: await asked }).toEqual({ how, served: undefined });
		}
	});

	it("never the session's next turn: the payer's signed-out login goes as it starts on another's", async () => {
		let { storage, sessions, issued, request, clock } = await fixture();
		await storage.users.put({ id: "U_owner", login: "hubot", avatarUrl: "", now: clock() });
		let owner = await sessions.issue("U_owner", { ...grant, accessToken: "ghu_owner" });
		// Mona caused the turn of hubot's Planner, so her own login rests for it, as its payer.
		await sessions.rest(owner.id, planning, turn);
		await sessions.rest(issued.id, payerWork("D_planning"), turn);
		await sessions.revoke(request);
		expect(sessions.held(issued.id)).toBe(true);
		let paying = { ...document, session: "S_planner" };
		expect((await sessions.forWork("U_test", paying))?.session.id).toBe(issued.id);
		// The session's next turn, hubot's own: Mona's login has nothing left, and goes.
		expect(await sessions.rest(owner.id, planning, { ...turn, turn: "T_2" })).toBe(true);
		expect(sessions.held(issued.id)).toBe(false);
		expect(await storage.sessions.get(issued.id, clock())).toBeUndefined();
		expect(await sessions.forWork("U_test", paying)).toBeUndefined();
	});

	it("no GitHub renewal for a turn its session has moved on from, while that move is still being stored", async () => {
		let { storage, issued, request, clock, options, advance } = await fixture();
		let gh = github();
		// This process still takes the earlier turn for running, as one whose view of it lags does.
		let sessions = new Sessions(
			storage,
			true,
			clock,
			options({ workRunning: () => true, refresh: gh.refresh }),
		);
		expect(await sessions.restoreSealed()).toBe(1);
		await sessions.rest(issued.id, planning, turn);
		await sessions.revoke(request);
		let served = await sessions.forWork("U_test", { ...document, session: "S_planner" });
		expect(served?.session.id).toBe(issued.id);
		// They sign in again on another browser.
		let again = await sessions.issue("U_test", { ...grant, accessToken: "ghu_again" });
		// The held login's token is due for renewal.
		advance(grant.accessExpiresIn * 1_000);
		// The session's next turn starts on the live login: storage has moved the session's rest off
		// the held login, and the turn's start hasn't come back yet.
		let stored = storage.sessions.rest.bind(storage.sessions);
		let moved = Promise.withResolvers<void>();
		let gate = Promise.withResolvers<void>();
		spyOn(storage.sessions, "rest").mockImplementationOnce(async (...args) => {
			let rested = await stored(...args);
			moved.resolve();
			await gate.promise;
			return rested;
		});
		let next = sessions.rest(again.id, planning, { ...turn, turn: "T_2" });
		await moved.promise;
		let call = async (token: string) => token;
		await expect(sessions.use(served!, call)).rejects.toMatchObject({ status: 401 });
		expect(gh.asked).toEqual([]);
		gate.resolve();
		expect(await next).toBe(true);
		// With nothing left resting on it, the held login goes, and only its ending asks GitHub.
		expect(sessions.held(issued.id)).toBe(false);
		expect(await storage.sessions.get(issued.id, clock())).toBeUndefined();
	});

	it("nothing for a turn its session moved on from when that move's answer was lost, though a later start is refused, until one is taken", async () => {
		let { storage, issued, request, clock, options, advance } = await fixture();
		let gh = github();
		let sessions = new Sessions(
			storage,
			true,
			clock,
			options({ workRunning: () => true, refresh: gh.refresh }),
		);
		expect(await sessions.restoreSealed()).toBe(1);
		await sessions.rest(issued.id, planning, turn);
		await sessions.revoke(request);
		let served = await sessions.forWork("U_test", { ...document, session: "S_planner" });
		expect(served?.session.id).toBe(issued.id);
		let again = await sessions.issue("U_test", { ...grant, accessToken: "ghu_again" });
		advance(grant.accessExpiresIn * 1_000);
		// The session's next turn is stored, and the answer is lost: storage let go of the kept login.
		let stored = storage.sessions.rest.bind(storage.sessions);
		spyOn(storage.sessions, "rest").mockImplementationOnce(async (...args) => {
			await stored(...args);
			throw new StorageError("unavailable", "the answer was lost");
		});
		await expect(sessions.rest(again.id, planning, { ...turn, turn: "T_2" })).rejects
			.toMatchObject({ failure: "unavailable" });
		expect(await storage.sessions.get(issued.id, clock())).toBeUndefined();
		let sent: string[] = [];
		let call = async (token: string) => {
			sent.push(token);
			return token;
		};
		await expect(sessions.use(served!, call)).rejects.toMatchObject({ status: 401 });
		expect(sent).toEqual([]);
		expect(gh.asked).toEqual([]);
		// A later start storage refuses, writing nothing, says nothing of the earlier one's write.
		spyOn(storage.sessions, "rest").mockImplementationOnce(async () => ({ ended: [] }));
		expect(await sessions.rest(again.id, planning, { ...turn, turn: "T_3" })).toBe(false);
		await expect(sessions.use(served!, call)).rejects.toMatchObject({ status: 401 });
		expect(sent).toEqual([]);
		// One storage takes: the earlier turn is still over.
		expect(await sessions.rest(again.id, planning, { ...turn, turn: "T_4" })).toBe(true);
		await expect(sessions.use(served!, call)).rejects.toMatchObject({ status: 401 });
		expect(sent).toEqual([]);
		expect(gh.asked).toEqual([]);
	});

	it("nothing for a turn its session moved on from while another start of the session is still under way, nor once that one's answer is lost and a later one is refused", async () => {
		let { storage, issued, request, clock, options, advance } = await fixture();
		let gh = github();
		let sessions = new Sessions(
			storage,
			true,
			clock,
			options({ workRunning: () => true, refresh: gh.refresh }),
		);
		expect(await sessions.restoreSealed()).toBe(1);
		await sessions.rest(issued.id, planning, turn);
		await sessions.revoke(request);
		let served = await sessions.forWork("U_test", { ...document, session: "S_planner" });
		expect(served?.session.id).toBe(issued.id);
		let again = await sessions.issue("U_test", { ...grant, accessToken: "ghu_again" });
		advance(grant.accessExpiresIn * 1_000);
		// T_2's write lands, and its answer is held; T_3's storage refuses, writing nothing.
		let stored = storage.sessions.rest.bind(storage.sessions);
		let landed = Promise.withResolvers<void>();
		let gate = Promise.withResolvers<void>();
		spyOn(storage.sessions, "rest")
			.mockImplementationOnce(async (...args) => {
				await stored(...args);
				landed.resolve();
				await gate.promise;
				throw new StorageError("unavailable", "the answer was lost");
			})
			.mockImplementationOnce(async () => ({ ended: [] }));
		let second = sessions.rest(again.id, planning, { ...turn, turn: "T_2" });
		await landed.promise;
		let third = sessions.rest(again.id, planning, { ...turn, turn: "T_3" });
		let sent: string[] = [];
		let call = async (token: string) => {
			sent.push(token);
			return token;
		};
		await expect(sessions.use(served!, call)).rejects.toMatchObject({ status: 401 });
		gate.resolve();
		await expect(second).rejects.toMatchObject({ failure: "unavailable" });
		expect(await third).toBe(false);
		await expect(sessions.use(served!, call)).rejects.toMatchObject({ status: 401 });
		expect(sent).toEqual([]);
		expect(gh.asked).toEqual([]);
	});

	it("writes a session's next start only once its start before is done, answer and all", async () => {
		let { storage, issued, request, clock, options, advance } = await fixture();
		let gh = github();
		let sessions = new Sessions(
			storage,
			true,
			clock,
			options({ workRunning: () => true, refresh: gh.refresh }),
		);
		expect(await sessions.restoreSealed()).toBe(1);
		await sessions.rest(issued.id, planning, turn);
		await sessions.revoke(request);
		let served = await sessions.forWork("U_test", { ...document, session: "S_planner" });
		let again = await sessions.issue("U_test", { ...grant, accessToken: "ghu_again" });
		advance(grant.accessExpiresIn * 1_000);
		let stored = storage.sessions.rest.bind(storage.sessions);
		let written: string[] = [];
		let landed = Promise.withResolvers<void>();
		let gate = Promise.withResolvers<void>();
		spyOn(storage.sessions, "rest")
			.mockImplementationOnce(async (...args) => {
				written.push(args[2].turn);
				let rested = await stored(...args);
				landed.resolve();
				await gate.promise;
				return rested;
			})
			.mockImplementationOnce(async (...args) => {
				written.push(args[2].turn);
				return stored(...args);
			});
		let second = sessions.rest(again.id, planning, { ...turn, turn: "T_2" });
		await landed.promise;
		let third = sessions.rest(again.id, planning, { ...turn, turn: "T_3" });
		await Bun.sleep(5);
		// T_3 waits for T_2's answer, however late it comes.
		expect(written).toEqual(["T_2"]);
		let call = async (token: string) => token;
		await expect(sessions.use(served!, call)).rejects.toMatchObject({ status: 401 });
		gate.resolve();
		expect(await second).toBe(true);
		expect(await third).toBe(true);
		expect(written).toEqual(["T_2", "T_3"]);
		// Kept here in the order storage took them: T_3 rests, and the earlier turns serve nothing.
		await expect(sessions.use(served!, call)).rejects.toMatchObject({ status: 401 });
		expect((await storage.sessions.get(again.id, clock()))?.rests?.map(rest => rest.turn.turn))
			.toEqual(["T_3"]);
		expect(await storage.sessions.get(issued.id, clock())).toBeUndefined();
	});

	it("no browser request, nor new work, that was being checked as its browser signed out", async () => {
		let { storage, issued, request, clock, options } = await fixture();
		let checking = false;
		let entered = Promise.withResolvers<void>();
		let gate = Promise.withResolvers<void>();
		let sessions = new Sessions(
			storage,
			true,
			clock,
			options({
				authorize: async () => {
					if (checking) {
						entered.resolve();
						await gate.promise;
					}
					return true;
				},
			}),
		);
		expect(await sessions.restoreSealed()).toBe(1);
		expect(await sessions.authenticate(request)).toBeDefined();
		await sessions.rest(issued.id, planning, turn);
		checking = true;
		let browsing = sessions.authenticate(request);
		let starting = sessions.forUser("U_test");
		await entered.promise;
		expect(await sessions.revoke(request)).toBe(issued.id);
		expect(sessions.held(issued.id)).toBe(true);
		gate.resolve();
		expect(await browsing).toBeUndefined();
		expect(await starting).toBeUndefined();
	});
});

describe("a GitHub call GitHub refuses", () => {
	it("renews the revision it sent, and never sends that refused token again", async () => {
		let { storage, issued, clock, options } = await fixture();
		let renewed = { ...grant, accessToken: "ghu_renewed", refreshToken: "ghr_renewed" };
		let renewals = 0;
		let refresh = async () => {
			renewals++;
			return renewed;
		};
		let writer = new Sessions(storage, true, clock, options({ refresh }));
		let other = new Sessions(storage, true, clock, options({ refresh, writer: () => false }));
		expect(await writer.restoreSealed()).toBe(1);
		expect(await other.restoreSealed()).toBe(1);
		// The other process is handed the login at its first revision.
		let first = await other.resolve(issued.id);
		expect(first?.access.revision).toBe(1);
		// The writer renews it meanwhile.
		let refused = async (token: string) => {
			if (token === grant.accessToken) throw new GitHubError("Bad credentials", 401);
			return token;
		};
		expect((await writer.use((await writer.resolve(issued.id))!, refused)).value).toBe(
			"ghu_renewed",
		);
		// The other process takes the renewed login as it hands it over; GitHub refuses that too.
		let sent: string[] = [];
		await expect(other.use(first!, async token => {
			sent.push(token);
			throw new GitHubError("Bad credentials", 401);
		})).rejects.toMatchObject({ status: 401 });
		// Only the writer renews it.
		expect([sent, renewals]).toEqual([["ghu_renewed"], 1]);
	});
});

describe("a turn starting as its login is signed out of", () => {
	it("rests on it while it still has its cookie, and is refused once it is gone: never on a deleted one", async () => {
		for (let signOutFirst of [false, true]) {
			let { storage, sessions, issued, request, clock } = await fixture();
			let [rested] = signOutFirst
				? (await Promise.all([sessions.revoke(request), sessions.rest(issued.id, planning, turn)]))
					.toReversed() as [boolean, unknown]
				: await Promise.all([sessions.rest(issued.id, planning, turn), sessions.revoke(request)]);
			let kept = await storage.sessions.get(issued.id, clock());
			if (rested) {
				expect(sessions.held(issued.id)).toBe(true);
				expect(kept?.rests?.map(rest => rest.turn)).toEqual([turn]);
			} else {
				expect(kept).toBeUndefined();
			}
			expect(await sessions.rest(issued.id, planning, turn)).toBe(false);
		}
	});
});

describe("what a sign-out tells what rests on the apps a login approved", () => {
	/** An app the login approved, its code redeemed, at the agent link. */
	async function approved(storage: MemoryStorage, sessionId: string, now: Date) {
		let clientId = `chopin_ci_${crypto.randomUUID()}`;
		let id = crypto.randomUUID();
		expect(
			await storage.oauth.approve({
				id,
				userId: "U_test",
				clientId,
				resource: `${persistence.origin}/api/v1/agent`,
				scopes: ["planner:attach"],
				sessionId,
				createdAt: now,
				codeHash: crypto.getRandomValues(new Uint8Array(32)),
				codeChallenge: "challenge",
				redirectUri: "",
				codeExpiresAt: new Date(now.getTime() + 60_000),
				generation: 0,
				usedAt: now,
			}, { id: clientId, name: "Agent", redirectUris: [], createdAt: now, usedAt: now }),
		).toBe(true);
		expect(await storage.oauth.redeem(id, now)).toBe(true);
		return async () => (await storage.oauth.grant(id))?.endedAt !== undefined;
	}

	it("tells a browser sign-out that holds the login once the apps it approved have ended", async () => {
		let { storage, issued, request, clock, options } = await fixture();
		let seen: boolean[] = [];
		let app = await approved(storage, issued.id, clock());
		let sessions = new Sessions(
			storage,
			true,
			clock,
			options({
				onSignedOut: async () => {
					seen.push(await app());
				},
			}),
		);
		expect(await sessions.restoreSealed()).toBe(1);
		await sessions.rest(issued.id, planning, turn);
		expect(await sessions.revoke(request)).toBe(issued.id);
		expect(sessions.held(issued.id)).toBe(true);
		expect(seen).toEqual([true]);
	});

	it("tells a sign-out everywhere, with no login left, once every app of the person has ended", async () => {
		let { storage, issued, clock, options } = await fixture();
		let app = await approved(storage, issued.id, clock());
		// Its login expired, which leaves its app connected: the person has no login left.
		expect(await storage.sessions.deleteExpired(new Date(issued.expiresAt.getTime() + 1))).toBe(1);
		expect(await app()).toBe(false);
		let seen: boolean[] = [];
		let everywhere = new Sessions(
			storage,
			true,
			clock,
			options({
				onSignedOutEverywhere: async () => {
					seen.push(await app());
				},
			}),
		);
		expect(await everywhere.signOutEverywhere("U_test")).toBe(0);
		expect(seen).toEqual([true]);
	});
});

describe("signing out everywhere", () => {
	it("records when on the database's clock, which a launch's start is compared with, not this server's", async () => {
		let { storage, sessions, clock } = await fixture();
		// The database's clock is an hour ahead of this server's, which stepped back.
		let database = new Date(clock().getTime() + 60 * 60_000);
		let adapter: StorageAdapter = storage;
		adapter.now = async () => database;
		await sessions.signOutEverywhere("U_test");
		expect(await storage.sessions.signedOutEverywhereAt("U_test")).toEqual(database);
		// A launch this server stamped half an hour after its own clock's sign-out, but begun before
		// the sign-out by the database's clock, is refused.
		expect(await signedOutSince(storage, "U_test", new Date(clock().getTime() + 30 * 60_000)))
			.toBe(true);
	});

	it("ends every login of the person at once, held or not, and says why", async () => {
		let { storage, sessions, issued, request, clock, ended } = await fixture();
		await sessions.rest(issued.id, planning, turn);
		await sessions.revoke(request);
		let second = await sessions.issue("U_test", grant);
		let machine = await sessions.delegate("U_test", async () => ({
			token: "ghu_machine",
			expiresAt: new Date(clock().getTime() + 60_000),
		}));
		expect(await sessions.signOutEverywhere("U_test")).toBe(3);
		for (let id of [issued.id, second.id, machine]) {
			expect(sessions.isLive(id)).toBe(false);
			expect(await storage.sessions.get(id, clock())).toBeUndefined();
		}
		expect(ended.map(end => end.ended?.because)).toEqual([
			"everywhere",
			"everywhere",
			"everywhere",
		]);
		expect(await sessions.forWork("U_test", document)).toBeUndefined();
	});

	it("takes every login of theirs out at once, before telling anything, and tells their launches once even with no login", async () => {
		let { storage, issued, request, clock, options } = await fixture();
		let gate = Promise.withResolvers<void>();
		let told: string[] = [];
		let everywhere: string[] = [];
		let sessions = new Sessions(
			storage,
			true,
			clock,
			options({
				onRevoked: async id => {
					told.push(id);
					await gate.promise;
				},
				onSignedOutEverywhere: async userId => {
					everywhere.push(userId);
				},
			}),
		);
		expect(await sessions.restoreSealed()).toBe(1);
		let second = await sessions.issue("U_test", { ...grant, accessToken: "ghu_second" });
		let ending = sessions.signOutEverywhere("U_test");
		while (told.length === 0) await Bun.sleep(1);
		// The first end is stalled: neither login serves anything meanwhile.
		expect(sessions.isLive(issued.id)).toBe(false);
		expect(sessions.isLive(second.id)).toBe(false);
		expect(await sessions.authenticate(request)).toBeUndefined();
		expect(await sessions.forUser("U_test")).toBeUndefined();
		expect(everywhere).toEqual(["U_test"]);
		gate.resolve();
		expect(await ending).toBe(2);
		expect(told.toSorted()).toEqual([issued.id, second.id].toSorted());
		// Someone with no login left at all: what was minted on their word still hears it.
		await storage.users.put({ id: "U_away", login: "away", avatarUrl: "", now: clock() });
		expect(await sessions.signOutEverywhere("U_away")).toBe(0);
		expect(everywhere).toEqual(["U_test", "U_away"]);
		expect(await storage.sessions.signedOutEverywhereAt("U_away")).toEqual(clock());
	});

	it("isn't undone by a restore of their logins that was under way", async () => {
		let { storage, issued, clock, options } = await fixture();
		let sessions = new Sessions(storage, true, clock, options());
		let entered = Promise.withResolvers<void>();
		let gate = Promise.withResolvers<void>();
		let among = storage.githubRefusals.lastRefusedAmong.bind(storage.githubRefusals);
		storage.githubRefusals.lastRefusedAmong = async people => {
			entered.resolve();
			await gate.promise;
			return among(people);
		};
		let restoring = sessions.restoreSealed();
		await entered.promise;
		expect(await sessions.signOutEverywhere("U_test")).toBe(1);
		gate.resolve();
		expect(await restoring).toBe(0);
		expect(await sessions.forUser("U_test")).toBeUndefined();
		expect(await sessions.resolve(issued.id)).toBeUndefined();
		expect(sessions.isLive(issued.id)).toBe(false);
	});

	it("isn't undone by a browser's restore of its login that was under way", async () => {
		let { storage, issued, request, clock, options } = await fixture();
		let sessions = new Sessions(storage, true, clock, options());
		let entered = Promise.withResolvers<void>();
		let gate = Promise.withResolvers<void>();
		let last = storage.githubRefusals.lastRefusedAt.bind(storage.githubRefusals);
		storage.githubRefusals.lastRefusedAt = async userId => {
			entered.resolve();
			await gate.promise;
			return last(userId);
		};
		let browsing = sessions.authenticate(request);
		await entered.promise;
		expect(await sessions.signOutEverywhere("U_test")).toBe(1);
		gate.resolve();
		expect(await browsing).toBeUndefined();
		expect(await sessions.resolve(issued.id)).toBeUndefined();
		expect(sessions.isLive(issued.id)).toBe(false);
	});

	it("refuses a launch begun while it was being written, whose start was read before a check of their sign-in that still answered then", async () => {
		let { storage, sessions, request, clock } = await fixture();
		// The database's clock moves on with each read.
		let at = clock().getTime();
		let adapter: StorageAdapter = storage;
		adapter.now = async () => new Date(at += 1_000);
		let entered = Promise.withResolvers<void>();
		let gate = Promise.withResolvers<void>();
		let deleteForUser = storage.sessions.deleteForUser.bind(storage.sessions);
		storage.sessions.deleteForUser = async (...args) => {
			entered.resolve();
			await gate.promise;
			return deleteForUser(...args);
		};
		let ending = sessions.signOutEverywhere("U_test");
		await entered.promise;
		// A launch begins while the sign-out is written: its start is read on the database's clock,
		// then its person's sign-in, which still answers.
		let started = await adapter.now();
		expect(await sessions.authenticate(request)).toBeDefined();
		gate.resolve();
		expect(await ending).toBe(1);
		expect(await signedOutSince(storage, "U_test", started)).toBe(true);
	});

	it("tells what it ended while every launch of theirs is still refused, then lets launches after it run", async () => {
		let { storage, clock, options } = await fixture();
		let at = clock().getTime();
		let adapter: StorageAdapter = storage;
		adapter.now = async () => new Date(at += 1_000);
		let refusedWhenTold: boolean[] = [];
		let sessions = new Sessions(
			storage,
			true,
			clock,
			options({
				onSignedOutEverywhere: async userId => {
					refusedWhenTold.push(await signedOutSince(storage, userId, new Date(at + 60 * 60_000)));
				},
			}),
		);
		expect(await sessions.signOutEverywhere("U_test")).toBe(1);
		expect(refusedWhenTold).toEqual([true]);
		expect(await signedOutSince(storage, "U_test", new Date(at))).toBe(true);
		expect(await signedOutSince(storage, "U_test", new Date(at + 1))).toBe(false);
	});

	it("refuses every launch of theirs until it is finished, when it can't be finished as it ends, and the writer's sweep finishes it without their signing out again", async () => {
		let { storage, issued, clock, options } = await fixture();
		let sessions = new Sessions(storage, true, clock, options());
		let finish = storage.sessions.finishSignOutEverywhere.bind(storage.sessions);
		storage.sessions.finishSignOutEverywhere = async () => {
			throw new StorageError("unavailable", "the database is not there");
		};
		expect(await sessions.signOutEverywhere("U_test")).toBe(1);
		expect(await storage.sessions.get(issued.id, clock())).toBeUndefined();
		expect(await signedOutSince(storage, "U_test", new Date(clock().getTime() + 60 * 60_000)))
			.toBe(true);
		storage.sessions.finishSignOutEverywhere = finish;
		let at = clock().getTime() + 5_000;
		let adapter: StorageAdapter = storage;
		adapter.now = async () => new Date(at);
		await sessions.sweep();
		expect(await storage.sessions.signedOutEverywhereAt("U_test")).toEqual(new Date(at));
		expect(await signedOutSince(storage, "U_test", new Date(at + 1))).toBe(false);
	});

	it("left pending by a writer that stopped before finishing it, is finished by the next writer's sweep, which tells it again", async () => {
		let { storage, clock, options } = await fixture();
		let lease = await testLease(storage);
		// The writer that signed them out stopped right after its write.
		await storage.sessions.deleteForUser("U_test", clock(), lease);
		expect(await storage.sessions.signedOutEverywhereAt("U_test")).toBe("pending");
		let told: string[] = [];
		let next = new Sessions(
			storage,
			true,
			clock,
			options({
				lease: () => lease,
				onSignedOutEverywhere: async userId => {
					told.push(userId);
				},
			}),
		);
		let at = clock().getTime() + 10_000;
		let adapter: StorageAdapter = storage;
		adapter.now = async () => new Date(at);
		await next.sweep();
		expect(told).toEqual(["U_test"]);
		expect(await storage.sessions.signedOutEverywhereAt("U_test")).toEqual(new Date(at));
		// Their next launch, after they sign in again, runs.
		expect(await signedOutSince(storage, "U_test", new Date(at + 1_000))).toBe(false);
		expect(await storage.sessions.pendingSignOutsEverywhere()).toEqual([]);
	});

	it("is finished only by itself: an earlier one finishing after it was written leaves it pending until it has ended what it ends", async () => {
		let { storage, clock, options } = await fixture();
		let at = clock().getTime();
		let adapter: StorageAdapter = storage;
		adapter.now = async () => new Date(at += 1_000);
		let telling = Promise.withResolvers<void>();
		let told = Promise.withResolvers<void>();
		let tells = 0;
		let sessions = new Sessions(
			storage,
			true,
			clock,
			options({
				onSignedOutEverywhere: async () => {
					if (tells++ > 0) return;
					telling.resolve();
					await told.promise;
				},
			}),
		);
		// The first sign-out everywhere is telling what it ended.
		let first = sessions.signOutEverywhere("U_test");
		await telling.promise;
		// They sign in again, and a second sign-out everywhere is written, its answer held.
		let again = await sessions.issue("U_test", { ...grant, accessToken: "ghu_again" });
		let request = new Request(`${persistence.origin}/api/session`, {
			headers: { cookie: again.cookie.split(";", 1)[0]! },
		});
		let written = Promise.withResolvers<void>();
		let answer = Promise.withResolvers<void>();
		let deleteForUser = storage.sessions.deleteForUser.bind(storage.sessions);
		storage.sessions.deleteForUser = async (...args) => {
			let ended = await deleteForUser(...args);
			written.resolve();
			await answer.promise;
			return ended;
		};
		let second = sessions.signOutEverywhere("U_test");
		await written.promise;
		// The first finishes now, which leaves the second's pending.
		told.resolve();
		expect(await first).toBe(1);
		expect(await storage.sessions.signedOutEverywhereAt("U_test")).toBe("pending");
		// A launch begins: its start is read, then the new sign-in, which still answers here.
		let started = await adapter.now();
		expect(await sessions.authenticate(request)).toBeDefined();
		answer.resolve();
		expect(await second).toBe(1);
		expect(await signedOutSince(storage, "U_test", started)).toBe(true);
	});

	it("is finished no earlier than a launch's start read before it, though the database's clock stepped back meanwhile", async () => {
		let { storage, sessions, request, clock } = await fixture();
		let readings = [clock().getTime() + 60_000];
		let adapter: StorageAdapter = storage;
		adapter.now = async () => new Date(readings.shift() ?? clock().getTime());
		adapter.latestNow = () => new Date(clock().getTime() + 60_000);
		// A launch's start is read, then its person's sign-in, which answers.
		let started = await adapter.now();
		expect(await sessions.authenticate(request)).toBeDefined();
		// The database's clock steps back a minute, and they are signed out everywhere.
		expect(await sessions.signOutEverywhere("U_test")).toBe(1);
		expect(await signedOutSince(storage, "U_test", started)).toBe(true);
	});

	it("refuses a launch by the sign-out generation it kept, whatever the clock said, and judges one that kept none by its start", async () => {
		let { storage, sessions, clock } = await fixture();
		let at = clock().getTime();
		let adapter: StorageAdapter = storage;
		adapter.now = async () => new Date(at);
		let before = await signOutGeneration(storage, "U_test");
		let started = new Date(at);
		// Signed out everywhere after the database's clock stepped back an hour.
		at -= 60 * 60_000;
		await sessions.signOutEverywhere("U_test");
		expect(await signedOutSince(storage, "U_test", started, before)).toBe(true);
		// One that kept no generation is judged by its start, as before.
		expect(await signedOutSince(storage, "U_test", started)).toBe(false);
		// One that read the generation after the sign-out runs, whatever its start.
		let after = await signOutGeneration(storage, "U_test");
		expect(after).toBeGreaterThan(before);
		expect(await signedOutSince(storage, "U_test", new Date(at - 1), after)).toBe(false);
	});

	it("is refused as unavailable past the writer lease, ending nothing", async () => {
		let { storage, issued, clock, options } = await fixture();
		let past = new Sessions(storage, true, clock, options({ writer: () => false }));
		await expect(past.signOutEverywhere("U_test")).rejects.toMatchObject({
			failure: "unavailable",
		});
		expect(await storage.sessions.get(issued.id, clock())).toBeDefined();
	});
});

/**
 * GitHub's side of a login's grants: each refresh token works once, and spends it as GitHub
 * answers; a refresh can be held in flight.
 */
function github() {
	let spent = new Set<string>();
	let asked: string[] = [];
	let next = 1;
	let hold: { entered: PromiseWithResolvers<void>; gate: PromiseWithResolvers<void> } | undefined;
	let lose = false;
	let refresh = async (refreshToken: string): Promise<GitHubTokenGrant> => {
		asked.push(refreshToken);
		if (spent.has(refreshToken)) {
			throw new GitHubTokenError("The refresh token passed is incorrect or expired.", 401, true);
		}
		spent.add(refreshToken);
		if (lose) {
			lose = false;
			throw new Error("socket hang up");
		}
		let answer = { ...grant, accessToken: `ghu_${next}`, refreshToken: `ghr_${next}` };
		next++;
		let held = hold;
		hold = undefined;
		if (held) {
			held.entered.resolve();
			await held.gate.promise;
		}
		return answer;
	};
	return {
		refresh,
		asked,
		/** Loses GitHub's answer to the next refresh, after GitHub has spent its token. */
		loseNext() {
			lose = true;
		},
		/** Holds the next refresh in flight, after GitHub has spent its token, until released. */
		holdNext() {
			hold = { entered: Promise.withResolvers(), gate: Promise.withResolvers() };
			return hold;
		},
	};
}

describe("a login ended while GitHub renews it", () => {
	for (let expired of [false, true]) {
		it(
			`has the grant GitHub answers revoked, and never presents the spent refresh token${
				expired ? ", its access token expired" : ""
			}`,
			async () => {
				let { storage, issued, request, clock, options, revoked, advance } = await fixture();
				let gh = github();
				let sessions = new Sessions(storage, true, clock, options({ refresh: gh.refresh }));
				expect(await sessions.restoreSealed()).toBe(1);
				// Due for renewal: the writer asks GitHub, which spends the token and answers late.
				advance(grant.accessExpiresIn * 1_000 - 60_000);
				let held = gh.holdNext();
				let resolving = sessions.resolve(issued.id);
				await held.entered.promise;
				if (expired) advance(120_000);
				// The browser signs out meanwhile, with nothing resting on the login.
				expect(await sessions.revoke(request)).toBe(issued.id);
				held.gate.resolve();
				await resolving;
				await sessions.revocations();
				expect(await storage.sessions.get(issued.id, clock())).toBeUndefined();
				expect(gh.asked).toEqual([grant.refreshToken]);
				// The token GitHub answered with, and the one the login had where it was still valid.
				expect(revoked.toSorted()).toEqual(
					expired ? ["ghu_1"] : [grant.accessToken, "ghu_1"].toSorted(),
				);
			},
		);
	}
});

describe("a login signed out of with its token still valid while GitHub renews it", () => {
	it("has that token revoked at once, though it runs out before GitHub answers", async () => {
		let { storage, issued, request, clock, options, revoked, advance } = await fixture();
		let gh = github();
		let sessions = new Sessions(storage, true, clock, options({ refresh: gh.refresh }));
		expect(await sessions.restoreSealed()).toBe(1);
		advance(grant.accessExpiresIn * 1_000 - 60_000);
		let held = gh.holdNext();
		let resolving = sessions.resolve(issued.id);
		await held.entered.promise;
		expect(await sessions.revoke(request)).toBe(issued.id);
		advance(120_000);
		held.gate.resolve();
		await resolving;
		await sessions.revocations();
		expect(revoked.toSorted()).toEqual([grant.accessToken, "ghu_1"].toSorted());
	});
});

describe("a login whose renewal's answer was lost", () => {
	it("never presents that refresh token again to revoke it", async () => {
		let { storage, issued, request, clock, options, revoked, advance } = await fixture();
		let gh = github();
		let sessions = new Sessions(storage, true, clock, options({ refresh: gh.refresh }));
		expect(await sessions.restoreSealed()).toBe(1);
		advance(grant.accessExpiresIn * 1_000 - 60_000);
		gh.loseNext();
		// GitHub spends the token, but its answer never arrives; the login goes on with its token.
		expect((await sessions.resolve(issued.id))?.access.token).toBe(grant.accessToken);
		advance(120_000);
		expect(await sessions.revoke(request)).toBe(issued.id);
		await sessions.revocations();
		expect(gh.asked).toEqual([grant.refreshToken]);
		expect(revoked).toEqual([]);
	});
});

describe("a renewal storage took before it heard back", () => {
	it("keeps the grant a read took from storage meanwhile, as the writer hands over", async () => {
		let { storage, issued, clock, options, revoked, advance } = await fixture();
		let gh = github();
		let writing = true;
		let sessions = new Sessions(
			storage,
			true,
			clock,
			options({ refresh: gh.refresh, writer: () => writing }),
		);
		expect(await sessions.restoreSealed()).toBe(1);
		advance(grant.accessExpiresIn * 1_000 - 60_000);
		let rotate = storage.sessions.rotate.bind(storage.sessions);
		let committed = Promise.withResolvers<void>();
		let heard = Promise.withResolvers<void>();
		storage.sessions.rotate = async (...args) => {
			let result = await rotate(...args);
			committed.resolve();
			await heard.promise;
			return result;
		};
		let renewing = sessions.resolve(issued.id);
		await committed.promise;
		// The lease goes to the next writer; a request here takes the login from storage, then waits
		// for the renewal under way.
		writing = false;
		let reading = sessions.resolve(issued.id);
		await Bun.sleep(10);
		heard.resolve();
		expect((await renewing)?.access.token).toBe("ghu_1");
		expect((await reading)?.access.token).toBe("ghu_1");
		await sessions.revocations();
		expect(revoked).toEqual([]);
		expect((await storage.sessions.get(issued.id, clock()))!.credentials!.revision).toBe(2);
	});

	it("revokes the grant whose write lost to a sign-out", async () => {
		let { storage, issued, request, clock, options, revoked, advance } = await fixture();
		let gh = github();
		let sessions = new Sessions(storage, true, clock, options({ refresh: gh.refresh }));
		expect(await sessions.restoreSealed()).toBe(1);
		advance(grant.accessExpiresIn * 1_000 - 60_000);
		let held = gh.holdNext();
		let renewing = sessions.resolve(issued.id);
		await held.entered.promise;
		// The sign-out lands while GitHub's answer is on its way: the renewal's write then loses.
		expect(await sessions.revoke(request)).toBe(issued.id);
		held.gate.resolve();
		expect(await renewing).toBeUndefined();
		await sessions.revocations();
		expect(revoked.toSorted()).toEqual([grant.accessToken, "ghu_1"].toSorted());
	});
});

describe("a login signed out of while the writer goes to renew it", () => {
	it("is revoked at GitHub by the sign-out, though the renewal found it gone first", async () => {
		let { storage, issued, request, clock, options, revoked, advance } = await fixture();
		let gh = github();
		let renewing = Promise.withResolvers<void>();
		let renew = Promise.withResolvers<void>();
		let sessions = new Sessions(
			storage,
			true,
			clock,
			options({
				refresh: gh.refresh,
				beforeRefresh: async () => {
					renewing.resolve();
					await renew.promise;
				},
			}),
		);
		expect(await sessions.restoreSealed()).toBe(1);
		advance(grant.accessExpiresIn * 1_000 - 60_000);
		let resolving = sessions.resolve(issued.id);
		await renewing.promise;
		// The sign-out deletes the login in storage, and the renewal reads storage before it goes on.
		let signOut = storage.sessions.signOut.bind(storage.sessions);
		let deleted = Promise.withResolvers<void>();
		let goOn = Promise.withResolvers<void>();
		storage.sessions.signOut = async (...args) => {
			let result = await signOut(...args);
			deleted.resolve();
			await goOn.promise;
			return result;
		};
		let signingOut = sessions.revoke(request);
		await deleted.promise;
		renew.resolve();
		expect(await resolving).toBeUndefined();
		goOn.resolve();
		expect(await signingOut).toBe(issued.id);
		await sessions.revocations();
		expect(gh.asked).toEqual([]);
		expect(revoked).toEqual([grant.accessToken]);
	});
});

describe("a held login's renewal", () => {
	it("asks GitHub only while a turn resting on it runs", async () => {
		let { storage, issued, request, clock, options, advance } = await fixture();
		let gh = github();
		let running = false;
		let writer = new Sessions(storage, true, clock, options({ refresh: gh.refresh }));
		expect(await writer.restoreSealed()).toBe(1);
		expect(await writer.rest(issued.id, planning, turn)).toBe(true);
		expect(await writer.revoke(request)).toBe(issued.id);
		// The turn has ended, though its rest is still kept, as a new writer starts with the login due.
		advance(grant.accessExpiresIn * 1_000 - 60_000);
		let next = new Sessions(
			storage,
			true,
			clock,
			options({ refresh: gh.refresh, workRunning: () => running, authorize: async () => true }),
		);
		expect(await next.restoreSealed()).toBe(1);
		await next.vetted();
		expect(await next.forWork("U_test", { ...document, session: "S_planner" })).toBeUndefined();
		expect(gh.asked).toEqual([]);
		// Its turn runs again: then it is renewed for it.
		running = true;
		expect((await next.forWork("U_test", { ...document, session: "S_planner" }))?.access.token)
			.toBe("ghu_1");
		expect(gh.asked).toEqual([grant.refreshToken]);
	});
});
