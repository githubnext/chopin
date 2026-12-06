import { describe, expect, it } from "bun:test";

import { MemoryStorage } from "../storage/memory/adapter";
import { Sessions } from "./session";

import type { GitHubTokenGrant } from "../github/client";
import type { OAuthGrantRecord } from "../storage/model";

const ORIGIN = "https://chopin.test";
const persistence = { key: new Uint8Array(32).fill(7), origin: ORIGIN, clientId: "test-app" };

function signIn(accessToken: string): GitHubTokenGrant {
	return {
		accessToken,
		accessExpiresIn: 28_800,
		refreshToken: `${accessToken}_refresh`,
		refreshExpiresIn: 15_897_600,
	};
}

/**
 * Mona's two sign-ins and Hubot's one, each having approved an app; GitHub's admission check, as a
 * restored or a browser's sign-in asks it, refuses only the token `refused` holds.
 */
async function world(
	extra: { onRevoked?: (id: string) => Promise<void>; onDeleted?: (id: string) => void } = {},
) {
	let storage = new MemoryStorage();
	let now = new Date("2026-08-13T12:00:00.000Z");
	let clock = () => now;
	let advance = (ms: number) => {
		now = new Date(now.getTime() + ms);
	};
	for (let [id, login] of [["U_mona", "mona"], ["U_hubot", "hubot"]] as const) {
		await storage.users.put({ id, login, avatarUrl: "", now });
	}
	let refused = { token: "" };
	let options = {
		persistence,
		authorize: async (_user: unknown, token: string) => token !== refused.token,
		// GitHub renews a sign-in's tokens under the same name.
		refresh: async (refreshToken: string) => signIn(refreshToken.replace(/_refresh$/, "")),
		...extra,
	};
	let sessions = new Sessions(storage, true, clock, options);
	let login = async (userId: string, token: string) => {
		let issued = await sessions.issue(userId, signIn(token));
		let cookie = issued.cookie.split(";", 1)[0]!;
		let approved = await approve(storage, userId, issued.id, now);
		return { ...issued, request: new Request(`${ORIGIN}/`, { headers: { cookie } }), approved };
	};
	let first = await login("U_mona", "ghu_first");
	let second = await login("U_mona", "ghu_second");
	let other = await login("U_hubot", "ghu_other");
	let ended = async (value: { approved: OAuthGrantRecord }) =>
		(await storage.oauth.grant(value.approved.id))?.endedAt !== undefined;
	let restart = () => new Sessions(storage, true, clock, options);
	return {
		storage,
		sessions,
		first,
		second,
		other,
		refused,
		ended,
		restart,
		options,
		clock,
		advance,
	};
}

/** An app the login approved, its code redeemed. */
async function approve(storage: MemoryStorage, userId: string, sessionId: string, now: Date) {
	let clientId = `chopin_ci_${crypto.randomUUID()}`;
	let grant: OAuthGrantRecord = {
		id: crypto.randomUUID(),
		userId,
		clientId,
		resource: `${ORIGIN}/mcp`,
		scopes: ["documents:read"],
		sessionId,
		createdAt: now,
		codeHash: crypto.getRandomValues(new Uint8Array(32)),
		codeChallenge: "challenge",
		redirectUri: "",
		codeExpiresAt: new Date(now.getTime() + 60_000),
		generation: 0,
		usedAt: now,
	};
	let client = { id: clientId, name: "Example app", redirectUris: [], createdAt: now, usedAt: now };
	expect(await storage.oauth.approve(grant, client)).toBe(true);
	expect(await storage.oauth.redeem(grant.id, now)).toBe(true);
	return grant;
}

describe("the apps a sign-in approved", () => {
	it("end with it when its browser signs out of it, and no other sign-in's do", async () => {
		let { sessions, first, second, other, ended } = await world();
		expect(await sessions.revoke(first.request)).toBe(first.id);
		expect(await ended(first)).toBe(true);
		expect(await ended(second)).toBe(false);
		expect(await ended(other)).toBe(false);
	});

	it("end with it when Chopin finds its person no longer admitted through it, and no other sign-in's do", async () => {
		let { sessions, first, second, other, refused, ended } = await world();
		refused.token = "ghu_first";
		expect(await sessions.resolve(first.id)).toBeUndefined();
		expect(await ended(first)).toBe(true);
		expect(await ended(second)).toBe(false);
		expect(await ended(other)).toBe(false);
	});

	it("end with it when a restarted server's check of its admission refuses it, and no other sign-in's do", async () => {
		let { storage, first, second, other, refused, ended, restart, clock } = await world();
		refused.token = "ghu_first";
		let taking = restart();
		expect(await taking.restoreSealed()).toBe(3);
		await taking.vetted();
		expect(await storage.sessions.get(first.id, clock())).toBeUndefined();
		expect(await ended(first)).toBe(true);
		expect(await ended(second)).toBe(false);
		expect(await ended(other)).toBe(false);
	});

	it("end with every sign-in of the person signed out everywhere, and no one else's", async () => {
		let { sessions, first, second, other, ended } = await world();
		expect(await sessions.signOutEverywhere("U_mona")).toBe(2);
		expect(await ended(first)).toBe(true);
		expect(await ended(second)).toBe(true);
		expect(await ended(other)).toBe(false);
	});

	it("end with it when it ends just before its expiry, however late its delete comes", async () => {
		// What the end tells waits past the sign-in's expiry; then storage refuses the delete once.
		let gate = Promise.withResolvers<void>();
		let entered = Promise.withResolvers<void>();
		let { storage, sessions, first, second, refused, ended, advance, clock } = await world({
			onRevoked: async () => {
				entered.resolve();
				await gate.promise;
			},
		});
		advance(30 * 24 * 60 * 60_000 - 1_000);
		refused.token = "ghu_first";
		let ending = sessions.resolve(first.id);
		await entered.promise;
		advance(2_000);
		expect(first.expiresAt <= clock()).toBe(true);
		let remove = storage.sessions.delete.bind(storage.sessions);
		let refusals = 0;
		storage.sessions.delete = async (...args) => {
			if (refusals++ === 0) throw new Error("database unavailable");
			return remove(...args);
		};
		gate.resolve();
		await ending.catch(() => undefined);
		expect(await ended(first)).toBe(false);
		// The clean-up makes the delete owed, as decided before the expiry.
		await sessions.cleanupExpired();
		expect(await ended(first)).toBe(true);
		expect(await ended(second)).toBe(false);
	});

	it("end with it when its browser signs out just before its expiry of a sign-in this server can't open, however long the sign-out takes", async () => {
		let { storage, first, second, ended, advance, clock } = await world();
		// A server under another origin can't open the sign-in, and finds it in storage alone.
		let elsewhere = new Sessions(storage, true, clock, {
			persistence: { ...persistence, origin: "https://elsewhere.test" },
		});
		advance(30 * 24 * 60 * 60_000 - 1_000);
		let read = storage.sessions.get.bind(storage.sessions);
		let entered = Promise.withResolvers<void>();
		let gate = Promise.withResolvers<void>();
		let reads = 0;
		// Its second read, which finds what storage keeps under the cookie's secret, answers slowly.
		storage.sessions.get = async (...args) => {
			let found = await read(...args);
			if (++reads === 2) {
				entered.resolve();
				await gate.promise;
			}
			return found;
		};
		let signingOut = elsewhere.revoke(first.request);
		await entered.promise;
		// Its expiry passes while that answer comes.
		advance(2_000);
		storage.sessions.get = read;
		gate.resolve();
		expect(await signingOut).toBe(first.id);
		expect(await storage.sessions.get(first.id, new Date(0))).toBeUndefined();
		expect(await ended(first)).toBe(true);
		expect(await ended(second)).toBe(false);
		expect(first.expiresAt <= clock()).toBe(true);
	});

	it("are ended by the time a link resting on one is told the sign-in is gone, so it reads its grant ended at once", async () => {
		let seen: string[] = [];
		let readAtGone: Promise<boolean> | undefined;
		let grants = { ended: async (_value: unknown) => false };
		let { sessions, first, refused, ended } = await world({
			onRevoked: async () => {
				seen.push(`told ended: app ended ${await grants.ended(first)}`);
			},
			onDeleted: () => {
				seen.push("told gone");
				// What a live agent link's recheck reads, as it is told.
				readAtGone = grants.ended(first);
			},
		});
		grants.ended = ended as typeof grants.ended;
		refused.token = "ghu_first";
		expect(await sessions.resolve(first.id)).toBeUndefined();
		// What rests on the sign-in hears it ended before its delete; what rests on its apps hears
		// once the delete, which ended them, committed.
		expect(seen).toEqual(["told ended: app ended false", "told gone"]);
		expect(await readAtGone).toBe(true);
	});

	it("outlive its own expiry, which isn't its person's doing", async () => {
		let { storage, first, second, ended } = await world();
		let afterExpiry = new Date(Date.parse("2026-08-13T12:00:00.000Z") + 31 * 24 * 60 * 60_000);
		expect(await storage.sessions.deleteExpired(afterExpiry)).toBe(3);
		expect(await ended(first)).toBe(false);
		expect(await ended(second)).toBe(false);
	});
});
