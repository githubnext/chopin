import { describe, expect, it } from "bun:test";

import { GitHubTokenError } from "../github/client";
import { MemoryStorage } from "../storage/memory/adapter";
import { plannerWork, Sessions } from "./session";

import type { GitHubTokenGrant } from "../github/client";
import type { StorageAdapter } from "../storage/port";

const PERSISTENCE = {
	key: new Uint8Array(32).fill(7),
	origin: "https://chopin.test",
	clientId: "test-app",
};
const GRANT: GitHubTokenGrant = {
	accessToken: "ghu_signed_in",
	accessExpiresIn: 28_800,
	refreshToken: "ghr_signed_in",
	refreshExpiresIn: 15_897_600,
};
const START = new Date("2026-08-13T12:00:00.000Z");
const HOUR = 60 * 60_000;

/** A gate one call waits at: `entered` once it gets there, and it goes on once `open` is called. */
function gate() {
	let entered = Promise.withResolvers<void>();
	let opened = Promise.withResolvers<void>();
	return {
		entered: entered.promise,
		open: () => opened.resolve(),
		async pass() {
			entered.resolve();
			await opened.promise;
		},
	};
}

/** Holds the next call of `method` on `target` at a gate, the calls after it not. */
function holdNext<T extends object, K extends keyof T>(target: T, method: K) {
	let original = (target[method] as (...args: unknown[]) => Promise<unknown>).bind(target);
	let held = gate();
	let armed = true;
	(target[method] as unknown) = async (...args: unknown[]) => {
		if (!armed) return original(...args);
		armed = false;
		await held.pass();
		return original(...args);
	};
	return held;
}

/** GitHub renewing grants: each refresh token once, the answer to the next one held at `hold`. */
function github() {
	let spent = new Set<string>();
	let next = 1;
	let hold: ReturnType<typeof gate> | undefined;
	return {
		holdNext() {
			hold = gate();
			return hold;
		},
		async refresh(refreshToken: string): Promise<GitHubTokenGrant> {
			if (spent.has(refreshToken)) {
				throw new GitHubTokenError("The refresh token passed is incorrect or expired.", 401, true);
			}
			spent.add(refreshToken);
			let answer = { ...GRANT, accessToken: `ghu_${next}`, refreshToken: `ghr_${next}` };
			next++;
			let held = hold;
			hold = undefined;
			await held?.pass();
			return answer;
		},
	};
}

/**
 * A login one process signed in, which the next process seals again as it restores it: `moved`, as
 * the deployment moved to another origin; `ahead`, as the first process's clock ran nine hours ahead
 * of the database's, which the next one reads as it takes over (`restoreSealed`); or `both`.
 */
async function signedIn(reason: "moved" | "ahead" | "both") {
	let storage = new MemoryStorage();
	let now = START;
	await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
	let gh = github();
	let revoked: string[] = [];
	let skew = reason === "moved" ? 0 : 9 * HOUR;
	let options = (persistence: typeof PERSISTENCE & { previousOrigins?: string[] }) => ({
		persistence,
		refresh: (refreshToken: string) => gh.refresh(refreshToken),
		revokeToken: async (token: string) => {
			revoked.push(token);
		},
	});
	let first = new Sessions(
		storage,
		true,
		() => new Date(now.getTime() + skew),
		options(PERSISTENCE),
	);
	let issued = await first.issue("U_test", GRANT);
	let adapter: StorageAdapter = storage;
	adapter.now = async () => now;
	let next = reason === "ahead"
		? PERSISTENCE
		: {
			...PERSISTENCE,
			origin: "https://chopin.example.com",
			previousOrigins: [PERSISTENCE.origin],
		};
	let request = new Request(`${next.origin}/api/session`, {
		headers: { cookie: issued.cookie.split(";", 1)[0]! },
	});
	return {
		storage,
		gh,
		revoked,
		first,
		id: issued.id,
		request,
		/** Another process of the deployment, on the database's clock. */
		process: () => new Sessions(storage, true, () => now, options(next)),
		/** Its access token due on the first process's clock, a minute before it expires. */
		due() {
			now = new Date(now.getTime() + GRANT.accessExpiresIn * 1_000 - 60_000);
		},
		advance(ms: number) {
			now = new Date(now.getTime() + ms);
		},
		clock: () => now,
	};
}

describe("a restore that seals a login again while another process renews it", () => {
	it("keeps what GitHub gave the renewal as the login's, for a login sealed under the origin the deployment moved from", async () => {
		let login = await signedIn("moved");
		login.due();
		// The first process claims the login's refresh token and asks GitHub, whose answer waits.
		let answering = login.gh.holdNext();
		let renewing = login.first.resolve(login.id);
		await answering.entered;
		let next = login.process();
		expect(await next.restoreSealed()).toBe(1);
		// Served as storage keeps it: the claim stands, and so does the revision it is on.
		let stored = await login.storage.sessions.get(login.id, login.clock());
		expect(stored?.credentials?.revision).toBe(1);
		expect(stored?.presented).toBeDefined();
		answering.open();
		expect((await renewing)?.access.token).toBe("ghu_1");
		await login.first.revocations();
		expect(login.revoked).toEqual([]);
		stored = await login.storage.sessions.get(login.id, login.clock());
		expect(stored?.credentials?.revision).toBe(2);
		expect(stored?.presented).toBeUndefined();
		// The next process to restore it finds the grant GitHub gave, and seals that again.
		let later = login.process();
		expect(await later.restoreSealed()).toBe(1);
		expect((await later.authenticate(login.request))?.access.token).toBe("ghu_1");
		expect((await login.storage.sessions.get(login.id, login.clock()))?.credentials?.revision)
			.toBe(3);
	});

	for (let reason of ["ahead", "both"] as const) {
		let what = reason === "ahead"
			? "a login made ahead of the database's clock"
			: "a login made ahead of the database's clock under the origin the deployment moved from";
		it(`still seals ${what} again as made at the takeover though a renewal has claimed it: that renewal's grant is revoked, and the login ends as its spent refresh token is refused`, async () => {
			let login = await signedIn(reason);
			login.due();
			let takeover = login.clock();
			let answering = login.gh.holdNext();
			let renewing = login.first.resolve(login.id);
			await answering.entered;
			let next = login.process();
			expect(await next.restoreSealed()).toBe(1);
			let stored = await login.storage.sessions.get(login.id, login.clock());
			expect(stored?.credentials?.revision).toBe(2);
			expect(stored?.createdAt).toEqual(takeover);
			answering.open();
			expect(await renewing).toBeUndefined();
			await login.first.revocations();
			expect(login.revoked).toEqual(["ghu_1"]);
			// Due here, its refresh token is the one GitHub spent: the login ends, here and in storage.
			login.advance(9 * HOUR + GRANT.accessExpiresIn * 1_000);
			expect(await next.resolve(login.id)).toBeUndefined();
			expect(await login.storage.sessions.get(login.id, login.clock())).toBeUndefined();
			expect(await login.process().authenticate(login.request)).toBeUndefined();
		});

		it(`ends ${what} on a refusal recorded after the takeover, in the next writer and in this one`, async () => {
			let login = await signedIn(reason);
			login.due();
			// Another process's renewal has claimed it as this one takes over; GitHub's answer is lost.
			let claim = new Uint8Array(48).fill(9);
			expect(await login.storage.sessions.present(login.id, 1, claim, undefined, login.clock()))
				.toBe(true);
			let next = login.process();
			expect(await next.restoreSealed()).toBe(1);
			// GitHub's refusal of them, recorded half an hour after the takeover: before the first
			// process's clock said they signed in.
			login.advance(30 * 60_000);
			expect(await login.storage.githubRefusals.refuse("U_test", login.clock(), login.clock()))
				.toBe(true);
			let after = login.process();
			expect(await after.authenticate(login.request)).toBeUndefined();
			expect(await after.restoreSealed()).toBe(0);
			await next.revokedAtGitHub("U_test", login.clock());
			expect(await next.resolve(login.id)).toBeUndefined();
			expect(await login.storage.sessions.get(login.id, login.clock())).toBeUndefined();
		});
	}

	it("takes the revision a renewal stored while it sealed a login made ahead of the database's clock again as made no later than the takeover too", async () => {
		let login = await signedIn("ahead");
		login.due();
		let takeover = login.clock();
		// This process reads the login and seals it again; meanwhile the first process renews it.
		let sealing = holdNext(login.storage.sessions, "rotate");
		let next = login.process();
		let restoring = next.restoreSealed();
		await sealing.entered;
		expect((await login.first.resolve(login.id))?.access.token).toBe("ghu_1");
		sealing.open();
		expect(await restoring).toBe(1);
		let stored = await login.storage.sessions.get(login.id, login.clock());
		expect(stored?.credentials?.revision).toBe(3);
		expect(stored?.createdAt).toEqual(takeover);
		expect((await next.resolve(login.id))?.access.token).toBe("ghu_1");
	});

	it("still holds a login signed out of and kept for the turn resting on it, when its re-seal under the new origin loses to a renewal that stored first", async () => {
		let login = await signedIn("moved");
		let planning = plannerWork("D_planning");
		// A Planner turn rests on the login, and its browser signs out: the login is kept for the turn.
		expect(await login.first.rest(login.id, planning, { session: "S_planner", turn: "T_1" }))
			.toBe(true);
		let browser = new Request(`${PERSISTENCE.origin}/api/session`, {
			headers: { cookie: login.request.headers.get("cookie")! },
		});
		expect(await login.first.revoke(browser)).toBe(login.id);
		login.due();
		// This process restores it and seals it again under the new origin; meanwhile the first
		// process's renewal for that turn stores the next revision.
		let sealing = holdNext(login.storage.sessions, "reseal");
		let next = login.process();
		let restoring = next.restoreSealed();
		await sealing.entered;
		expect((await login.first.forWork("U_test", { document: "D_planning" }))?.access.token)
			.toBe("ghu_1");
		sealing.open();
		await restoring;
		expect(next.held(login.id)).toBe(true);
		expect((await next.forWork("U_test", { document: "D_planning" }))?.access.token).toBe("ghu_1");
	});

	it("opens nothing for a browser whose restore under the new origin lost its re-seal to a renewal, where its login was signed out of meanwhile", async () => {
		let login = await signedIn("moved");
		let planning = plannerWork("D_planning");
		expect(await login.first.rest(login.id, planning, { session: "S_planner", turn: "T_1" }))
			.toBe(true);
		login.due();
		// The browser's request restores the login and seals it again under the new origin; meanwhile
		// it is signed out of, kept for the turn resting on it, and renewed for that turn.
		let sealing = holdNext(login.storage.sessions, "reseal");
		let next = login.process();
		let browsing = next.authenticate(login.request);
		await sealing.entered;
		let browser = new Request(`${PERSISTENCE.origin}/api/session`, {
			headers: { cookie: login.request.headers.get("cookie")! },
		});
		expect(await login.first.revoke(browser)).toBe(login.id);
		expect((await login.first.forWork("U_test", { document: "D_planning" }))?.access.token)
			.toBe("ghu_1");
		sealing.open();
		expect(await browsing).toBeUndefined();
		expect(next.held(login.id)).toBe(false);
	});
});
