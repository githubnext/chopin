import { describe, expect, it, spyOn } from "bun:test";

import { keyVaultKeyId } from "../azure/key-vault";
import { GitHubClient, GitHubError, GitHubTokenError } from "../github/client";
import { MemoryStorage } from "../storage/memory/adapter";
import { StorageError } from "../storage/errors";
import { CredentialKeyUnavailable, CredentialSealer } from "./sealing";
import { WriterLease } from "../storage/writer-lease";
import { AuthorizationEnded, plannerWork, REST_QUIET_MS, Sessions } from "./session";

import type { AuthenticatedSession } from "./session";
import type { GitHubTokenGrant } from "../github/client";
import type { Lease, StoredWebSession } from "../storage/model";
import type { CredentialVault } from "./sealing";
import type { LeaseStore, StorageAdapter } from "../storage/port";

let persistence = {
	key: new Uint8Array(32).fill(7),
	origin: "https://chopin.test",
	clientId: "test-app",
};
let grant: GitHubTokenGrant = {
	accessToken: "ghu_persisted_secret",
	accessExpiresIn: 28_800,
	refreshToken: "ghr_persisted_secret",
	refreshExpiresIn: 15_897_600,
};

async function fixture(signedIn = grant) {
	let storage = new MemoryStorage();
	let now = new Date("2026-08-13T12:00:00.000Z");
	let clock = () => now;
	await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
	let sessions = new Sessions(storage, true, clock, { persistence });
	let issued = await sessions.issue("U_test", signedIn);
	let cookie = issued.cookie.split(";", 1)[0]!;
	let request = new Request(`${persistence.origin}/api/session`, { headers: { cookie } });
	return {
		storage,
		sessions,
		issued,
		request,
		clock,
		advance: (ms: number) => {
			now = new Date(now.getTime() + ms);
		},
	};
}

/**
 * GitHub's tokens for mona's authorization of the App, as GitHub keeps them: spending a refresh token
 * ends it and the access token it came with, and revoking the authorization ends every one of them.
 */
class GitHubTokens {
	/** Each live refresh token, and the access token that came with it. */
	readonly #live = new Map<string, string>();
	#minted = 0;
	/** The access tokens Chopin asked GitHub about, in order. */
	readonly checked: string[] = [];

	grant(name: string): GitHubTokenGrant {
		let minted = { ...grant, accessToken: `ghu_${name}`, refreshToken: `ghr_${name}` };
		this.#live.set(minted.refreshToken, minted.accessToken);
		return minted;
	}

	refresh = async (refreshToken: string): Promise<GitHubTokenGrant> => {
		if (!this.#live.delete(refreshToken)) {
			throw new GitHubTokenError("GitHub rejected the token refresh", 401, true);
		}
		return this.grant(`rotated_${++this.#minted}`);
	};

	checkToken = async (accessToken: string): Promise<boolean> => {
		this.checked.push(accessToken);
		return [...this.#live.values()].includes(accessToken);
	};

	revokeAuthorization(): void {
		this.#live.clear();
	}
}

/**
 * mona signed in on a phone, then an hour later on a laptop, through a writer that stored both and
 * refreshed the phone's tokens near their end; `writer` is a process that takes over and restores
 * them. The laptop's access token then has an hour left, the phone's about eight.
 */
async function laptopAndPhone(
	options: { checkToken?: (accessToken: string) => Promise<boolean> } = {},
) {
	let storage = new MemoryStorage();
	let now = new Date("2026-08-13T12:00:00.000Z");
	let clock = () => now;
	let advance = (ms: number) => {
		now = new Date(now.getTime() + ms);
	};
	await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
	let github = new GitHubTokens();
	let leaving = new Sessions(storage, true, clock, { persistence, refresh: github.refresh });
	let phone = await leaving.issue("U_test", github.grant("phone"));
	advance(60 * 60 * 1_000);
	let laptop = await leaving.issue("U_test", github.grant("laptop"));
	advance(7 * 60 * 60 * 1_000 - 4 * 60_000);
	expect((await leaving.resolve(phone.id))?.access.token).toBe("ghu_rotated_1");
	let writer = () =>
		new Sessions(storage, true, clock, {
			persistence,
			refresh: github.refresh,
			checkToken: options.checkToken ?? github.checkToken,
		});
	return { storage, clock, advance, github, laptop, phone, writer };
}

describe("encrypted hosted sessions", () => {
	it("asks GitHub about a sign-in at the newer of its held and stored revisions", async () => {
		let { storage, sessions: here, issued, clock } = await fixture();
		let valid = new Set(["ghu_refreshed"]);
		let asking = new Sessions(storage, true, clock, {
			persistence,
			checkToken: async token => valid.has(token),
		});
		// Another process holds the same login and refreshes it: storage keeps the newer token.
		let writer = new Sessions(storage, true, clock, {
			persistence,
			refresh: async () => ({
				...grant,
				accessToken: "ghu_refreshed",
				refreshToken: "ghr_refreshed",
			}),
		});
		expect(await writer.restoreSealed()).toBe(1);
		expect(await asking.restoreSealed()).toBe(1);
		let first = true;
		await writer.use((await writer.resolve(issued.id))!, async token => {
			if (first) {
				first = false;
				throw new GitHubError("Bad credentials", 401);
			}
			return token;
		});
		expect((await asking.authorization("U_test")).stands).toBe(true);
		expect(here).toBeDefined();
	});

	it("asks GitHub about the tokens refreshed last, and takes its no for the rest", async () => {
		let { storage, sessions, issued, clock, advance } = await fixture();
		let refreshing = new Sessions(storage, true, clock, {
			persistence,
			refresh: async () => ({
				...grant,
				accessToken: "ghu_refreshed",
				refreshToken: "ghr_refreshed",
			}),
		});
		for (let n = 2; n <= 4; n++) {
			advance(1_000);
			await sessions.issue("U_test", { ...grant, accessToken: `ghu_${n}` });
		}
		// The oldest sign-in is refreshed after the others began: its token runs out last.
		advance(1_000);
		expect(await refreshing.restoreSealed()).toBe(4);
		let first = true;
		await refreshing.use((await refreshing.resolve(issued.id))!, async token => {
			if (first) {
				first = false;
				throw new GitHubError("Bad credentials", 401);
			}
			return token;
		});
		let valid = new Set(["ghu_refreshed"]);
		let asked: string[] = [];
		let asking = new Sessions(storage, true, clock, {
			persistence,
			checkToken: async token => {
				asked.push(token);
				return valid.has(token);
			},
		});
		expect((await asking.authorization("U_test")).stands).toBe(true);
		expect(asked).toHaveLength(3);
		// GitHub takes none of the three refreshed last: its no stands for the rest too.
		valid.clear();
		for (let n = 5; n <= 12; n++) {
			advance(1_000);
			await sessions.issue("U_test", { ...grant, accessToken: `ghu_${n}` });
		}
		expect((await asking.authorization("U_test")).stands).toBe(false);
	});

	it("ends, for a revocation GitHub reported, the sign-ins begun by its time, held here or kept in storage alone, once storage can", async () => {
		let { storage, sessions: elsewhere, issued, clock, advance } = await fixture();
		let here = new Sessions(storage, true, clock, { persistence });
		let mine = await here.issue("U_test", { ...grant, accessToken: "ghu_mine" });
		let at = clock();
		expect(await storage.githubRefusals.refuse("U_test", at, at)).toBe(true);
		let remove = storage.sessions.deleteRefusedOf.bind(storage.sessions);
		let failing = true;
		storage.sessions.deleteRefusedOf = async (...args) => {
			if (failing) {
				failing = false;
				throw new Error("storage is unavailable");
			}
			return remove(...args);
		};
		await expect(here.revokedAtGitHub("U_test", at, at)).rejects.toThrow();
		// Storage may have deleted it all the same: until storage answers, it serves nothing.
		expect(here.isLive(mine.id)).toBe(false);
		expect(await storage.sessions.get(mine.id, clock())).toBeDefined();
		// Asked again, as a redelivery does: every sign-in begun by then ends, held here or not.
		await here.revokedAtGitHub("U_test", at, at);
		expect(here.isLive(mine.id)).toBe(false);
		expect(await storage.sessions.get(mine.id, clock())).toBeUndefined();
		expect(await storage.sessions.get(issued.id, clock())).toBeUndefined();

		// They sign in again, and GitHub refuses them anew later: that refusal's, not this delivery's.
		advance(1_000);
		let later = await elsewhere.issue("U_test", { ...grant, accessToken: "ghu_later" });
		advance(1_000);
		expect(await storage.githubRefusals.refuse("U_test", clock(), clock())).toBe(true);
		await here.revokedAtGitHub("U_test", at, at);
		expect(await storage.sessions.get(later.id, clock())).toBeDefined();
	});

	it("serves nothing of a sign-in a refusal ends once storage has deleted it, before storage's answer comes back", async () => {
		let { storage, sessions, issued, clock } = await fixture();
		let revision = (await sessions.inspect(issued.id))!.access.revision;
		let at = clock();
		expect(await storage.githubRefusals.refuse("U_test", at, at)).toBe(true);
		let remove = storage.sessions.deleteRefusedOf.bind(storage.sessions);
		let deleted = Promise.withResolvers<void>();
		let answer = Promise.withResolvers<void>();
		storage.sessions.deleteRefusedOf = async (...args) => {
			let result = await remove(...args);
			deleted.resolve();
			await answer.promise;
			return result;
		};
		let ending = sessions.revokedAtGitHub("U_test", at, at);
		await deleted.promise;
		expect(await storage.sessions.get(issued.id, clock())).toBeUndefined();
		expect(sessions.isLive(issued.id)).toBe(false);
		expect(sessions.token(issued.id, revision)).toBeUndefined();
		expect(await sessions.inspect(issued.id)).toBeUndefined();
		expect(await sessions.forUser("U_test")).toBeUndefined();
		answer.resolve();
		await ending;
		expect(sessions.isLive(issued.id)).toBe(false);
		expect(await sessions.inspect(issued.id)).toBeUndefined();
	});

	it("serves a sign-in a refusal's end leaves, but not while another end of their sign-ins that deletes it is under way", async () => {
		let { storage, sessions, issued, clock, advance } = await fixture();
		let at = clock();
		expect(await storage.githubRefusals.refuse("U_test", at, at)).toBe(true);
		// They sign in again, and GitHub refuses them anew later.
		advance(1_000);
		let later = await sessions.issue("U_test", { ...grant, accessToken: "ghu_later" });
		advance(1_000);
		expect(await storage.githubRefusals.refuse("U_test", clock(), clock())).toBe(true);
		// The first refusal's delivery ends only what was begun by its time: the later sign-in serves. Its
		// first delete fails before it writes anything, and its redelivery is answered.
		let original = storage.sessions.deleteRefusedOf;
		storage.sessions.deleteRefusedOf = async () => {
			storage.sessions.deleteRefusedOf = original;
			throw new Error("storage is unavailable");
		};
		await expect(sessions.revokedAtGitHub("U_test", at, at)).rejects.toThrow();
		expect(sessions.isLive(later.id)).toBe(false);
		await sessions.revokedAtGitHub("U_test", at, at);
		expect(sessions.isLive(issued.id)).toBe(false);
		expect(sessions.isLive(later.id)).toBe(true);
		expect((await sessions.inspect(later.id))?.access.token).toBe("ghu_later");

		// The recheck ends what the newer refusal covers; that delivery comes again meanwhile, and ends
		// first, leaving the later sign-in, which the recheck's delete then takes.
		let remove = storage.sessions.deleteRefusedOf.bind(storage.sessions);
		let go = Promise.withResolvers<void>();
		let deleted = Promise.withResolvers<void>();
		let answer = Promise.withResolvers<void>();
		let first = true;
		storage.sessions.deleteRefusedOf = async (...args) => {
			if (!first) return remove(...args);
			first = false;
			await go.promise;
			let result = await remove(...args);
			deleted.resolve();
			await answer.promise;
			return result;
		};
		let recheck = sessions.revokedAtGitHub("U_test", clock());
		await sessions.revokedAtGitHub("U_test", at, at);
		expect(await storage.sessions.get(later.id, clock())).toBeDefined();
		go.resolve();
		await deleted.promise;
		expect(await storage.sessions.get(later.id, clock())).toBeUndefined();
		expect(sessions.isLive(later.id)).toBe(false);
		expect(await sessions.inspect(later.id)).toBeUndefined();
		answer.resolve();
		await recheck;
		expect(sessions.isLive(later.id)).toBe(false);
	});

	it("serves nothing of a sign-in a refusal's delete got no answer for until the recheck's end of them is answered, and ends it then if storage deleted it", async () => {
		let { storage, clock, advance } = await fixture();
		let ended: unknown[] = [];
		let sessions = new Sessions(storage, true, clock, {
			persistence,
			onRevoked: async (id, end) => void ended.push({ id, ...end }),
		});
		let mine = await sessions.issue("U_test", { ...grant, accessToken: "ghu_mine" });
		let at = clock();
		expect(await storage.githubRefusals.refuse("U_test", at, at)).toBe(true);
		// The delete lands, and its answer is lost.
		let remove = storage.sessions.deleteRefusedOf;
		storage.sessions.deleteRefusedOf = async (...args) => {
			storage.sessions.deleteRefusedOf = remove;
			await remove(...args);
			throw new Error("the connection ended");
		};
		await expect(sessions.revokedAtGitHub("U_test", at, at)).rejects.toThrow();
		expect(await storage.sessions.get(mine.id, clock())).toBeUndefined();
		expect(sessions.isLive(mine.id)).toBe(false);
		expect(await sessions.inspect(mine.id)).toBeUndefined();
		expect(await sessions.forUser("U_test")).toBeUndefined();
		expect(ended).toEqual([]);
		// The next recheck ends them again, and storage answers: it keeps it no more, so it ends here.
		await sessions.recheckRefusals();
		await sessions.refusalEnds();
		expect(ended).toEqual([{ id: mine.id, userId: "U_test", because: "refused", before: at }]);
		expect(sessions.isLive(mine.id)).toBe(false);
		expect(await sessions.inspect(mine.id)).toBeUndefined();

		// They sign in again, GitHub refuses them anew, and that delete fails before it writes anything.
		advance(1_000);
		let again = await sessions.issue("U_test", { ...grant, accessToken: "ghu_again" });
		advance(1_000);
		let refusedAt = clock();
		expect(await storage.githubRefusals.refuse("U_test", refusedAt, refusedAt)).toBe(true);
		storage.sessions.deleteRefusedOf = async () => {
			storage.sessions.deleteRefusedOf = remove;
			throw new Error("storage is unavailable");
		};
		await expect(sessions.revokedAtGitHub("U_test", refusedAt)).rejects.toThrow();
		expect(sessions.isLive(again.id)).toBe(false);
		expect(await sessions.inspect(again.id)).toBeUndefined();
		// A sign-in since lifts that refusal: made again, the end finds storage keeping it, and it serves.
		advance(1_000);
		await storage.githubRefusals.signedIn("U_test", clock());
		await sessions.recheckRefusals();
		await sessions.refusalEnds();
		expect(sessions.isLive(again.id)).toBe(true);
		expect((await sessions.inspect(again.id))?.access.token).toBe("ghu_again");
		expect(ended).toHaveLength(1);
	});

	it("serves nothing of a sign-in that joins after a refusal's delete without an answer removed it, until an end that asked about it is answered", async () => {
		let { storage, clock } = await fixture();
		let ended: unknown[] = [];
		let sessions = new Sessions(storage, true, clock, {
			persistence,
			onRevoked: async (id, end) => void ended.push({ id, ...end }),
		});
		// A sign-in's row is stored, and its answer is slow to come back.
		let create = storage.sessions.create;
		let created = Promise.withResolvers<void>();
		let answer = Promise.withResolvers<void>();
		storage.sessions.create = async (...args) => {
			storage.sessions.create = create;
			await create(...args);
			created.resolve();
			await answer.promise;
		};
		let signingIn = sessions.issue("U_test", { ...grant, accessToken: "ghu_late" });
		await created.promise;
		// GitHub's refusal covers it, and its delete removes the row, but that answer is lost.
		let at = clock();
		expect(await storage.githubRefusals.refuse("U_test", at, at)).toBe(true);
		let remove = storage.sessions.deleteRefusedOf;
		storage.sessions.deleteRefusedOf = async (...args) => {
			let result = await remove(...args);
			expect(result.deleted).toHaveLength(2);
			throw new Error("the connection ended");
		};
		await expect(sessions.revokedAtGitHub("U_test", at, at)).rejects.toThrow();
		// The recheck ends them again, and the sign-in joins while that end's answer comes back.
		let asked = Promise.withResolvers<void>();
		let go = Promise.withResolvers<void>();
		storage.sessions.deleteRefusedOf = async (...args) => {
			storage.sessions.deleteRefusedOf = remove;
			let result = await remove(...args);
			asked.resolve();
			await go.promise;
			return result;
		};
		await sessions.recheckRefusals();
		await asked.promise;
		answer.resolve();
		let late = await signingIn;
		expect(await storage.sessions.get(late.id, clock())).toBeUndefined();
		expect(sessions.isLive(late.id)).toBe(false);
		expect(await sessions.inspect(late.id)).toBeUndefined();
		go.resolve();
		await sessions.refusalEnds();
		expect(sessions.isLive(late.id)).toBe(false);
		expect(await sessions.inspect(late.id)).toBeUndefined();
		// The next recheck asks about it: storage keeps it no more, so it ends.
		await sessions.recheckRefusals();
		await sessions.refusalEnds();
		expect(ended).toContainEqual({ id: late.id, userId: "U_test", because: "refused", before: at });
		expect(sessions.isLive(late.id)).toBe(false);
	});

	it("ends a machine's login on a refused person's word whose row a refusal's delete without an answer removed, once the recheck's end is answered", async () => {
		let { storage, clock } = await fixture();
		let ended: string[] = [];
		let sessions = new Sessions(storage, true, clock, {
			persistence,
			onRevoked: async id => void ended.push(id),
		});
		let machine = await sessions.delegate("U_test", async () => ({
			token: "ghu_machine",
			expiresAt: new Date(clock().getTime() + 3_600_000),
		}));
		let at = clock();
		expect(await storage.githubRefusals.refuse("U_test", at, at)).toBe(true);
		let remove = storage.sessions.deleteRefusedOf;
		storage.sessions.deleteRefusedOf = async (...args) => {
			storage.sessions.deleteRefusedOf = remove;
			await remove(...args);
			throw new Error("the connection ended");
		};
		await expect(sessions.revokedAtGitHub("U_test", at, at)).rejects.toThrow();
		expect(await storage.sessions.get(machine, clock())).toBeUndefined();
		expect(sessions.isLive(machine)).toBe(false);
		await sessions.recheckRefusals();
		await sessions.refusalEnds();
		expect(ended).toContain(machine);
		expect(sessions.isLive(machine)).toBe(false);
	});

	it("serves nothing of a sign-in that joins after a refusal's answered delete removed it, and ends it at the recheck though the refusal was lifted since", async () => {
		let { storage, clock, advance } = await fixture();
		let ended: unknown[] = [];
		let sessions = new Sessions(storage, true, clock, {
			persistence,
			onRevoked: async (id, end) => void ended.push({ id, ...end }),
		});
		// A sign-in's row is stored, and its answer is slow to come back.
		let create = storage.sessions.create;
		let created = Promise.withResolvers<void>();
		let answer = Promise.withResolvers<void>();
		storage.sessions.create = async (...args) => {
			storage.sessions.create = create;
			await create(...args);
			created.resolve();
			await answer.promise;
		};
		let signingIn = sessions.issue("U_test", { ...grant, accessToken: "ghu_late" });
		await created.promise;
		// GitHub's refusal covers it, and its delete removes the row and is answered before the sign-in's.
		let at = clock();
		expect(await storage.githubRefusals.refuse("U_test", at, at)).toBe(true);
		await sessions.revokedAtGitHub("U_test", at, at);
		// Time passes and a newer sign-in lifts the refusal before the slow create answer arrives.
		advance(1_000);
		await storage.githubRefusals.signedIn("U_test", clock());
		answer.resolve();
		let late = await signingIn;
		expect(await storage.sessions.get(late.id, clock())).toBeUndefined();
		expect(sessions.isLive(late.id)).toBe(false);
		expect(await sessions.inspect(late.id)).toBeUndefined();
		// No recheck ends them as refused now; the one that asks about it finds storage keeps it no
		// more, and it ends with the refusal end's own time, not the later arrival time.
		await sessions.recheckRefusals();
		await sessions.refusalEnds();
		expect(ended).toContainEqual({ id: late.id, userId: "U_test", because: "refused", before: at });
		expect(sessions.isLive(late.id)).toBe(false);
		expect(await sessions.inspect(late.id)).toBeUndefined();
	});

	it("serves nothing of a delegated login whose create answer arrives after a refusal's answered delete removed it, and ends it at the recheck", async () => {
		let { storage, clock, advance } = await fixture();
		let ended: unknown[] = [];
		let sessions = new Sessions(storage, true, clock, {
			persistence,
			onRevoked: async (id, end) => void ended.push({ id, ...end }),
		});
		let create = storage.sessions.create;
		let created = Promise.withResolvers<void>();
		let answer = Promise.withResolvers<void>();
		storage.sessions.create = async (...args) => {
			storage.sessions.create = create;
			await create(...args);
			created.resolve();
			await answer.promise;
		};
		let delegating = sessions.delegate("U_test", async () => ({
			token: "ghu_machine_late",
			expiresAt: new Date(clock().getTime() + 3_600_000),
		}));
		await created.promise;
		let at = clock();
		expect(await storage.githubRefusals.refuse("U_test", at, at)).toBe(true);
		await sessions.revokedAtGitHub("U_test", at, at);
		advance(1_000);
		await storage.githubRefusals.signedIn("U_test", clock());
		answer.resolve();
		let machine = await delegating;
		expect(await storage.sessions.get(machine, clock())).toBeUndefined();
		expect(sessions.isLive(machine)).toBe(false);
		expect(await sessions.inspect(machine)).toBeUndefined();
		await sessions.recheckRefusals();
		await sessions.refusalEnds();
		expect(ended).toContainEqual({ id: machine, userId: "U_test", because: "refused", before: at });
		expect(sessions.isLive(machine)).toBe(false);
	});

	it("serves nothing of a sign-in restored on a browser cookie whose refusal check answered before a refusal's delete removed it", async () => {
		let { storage, clock, advance } = await fixture();
		let writer = new Sessions(storage, true, clock, { persistence });
		let issued = await writer.issue("U_test", { ...grant, accessToken: "ghu_restored" });
		let cookie = issued.cookie.split(";", 1)[0]!;
		let request = () => new Request(`${persistence.origin}/api/session`, { headers: { cookie } });
		let ended: unknown[] = [];
		let next = new Sessions(storage, true, clock, {
			persistence,
			onRevoked: async (id, end) => void ended.push({ id, ...end }),
		});
		// Its refusal check reads storage before the refusal, and its answer is slow to come back.
		let lastRefusedAt = storage.githubRefusals.lastRefusedAt.bind(storage.githubRefusals);
		let checked = Promise.withResolvers<void>();
		let answer = Promise.withResolvers<void>();
		storage.githubRefusals.lastRefusedAt = async (...args) => {
			storage.githubRefusals.lastRefusedAt = lastRefusedAt;
			let result = await lastRefusedAt(...args);
			checked.resolve();
			await answer.promise;
			return result;
		};
		let authenticating = next.authenticate(request());
		await checked.promise;
		let at = clock();
		expect(await storage.githubRefusals.refuse("U_test", at, at)).toBe(true);
		await next.revokedAtGitHub("U_test", at, at);
		advance(1_000);
		await storage.githubRefusals.signedIn("U_test", clock());
		answer.resolve();
		expect(await authenticating).toBeUndefined();
		expect(next.isLive(issued.id)).toBe(false);
		expect(await next.inspect(issued.id)).toBeUndefined();
		await next.recheckRefusals();
		await next.refusalEnds();
		expect(ended).toContainEqual({
			id: issued.id,
			userId: "U_test",
			because: "refused",
			before: at,
		});
		expect(next.isLive(issued.id)).toBe(false);
	});

	it("serves nothing of a sign-in restored on takeover whose refusal check answered before a refusal's delete removed it", async () => {
		let { storage, clock, advance } = await fixture();
		let writer = new Sessions(storage, true, clock, { persistence });
		let issued = await writer.issue("U_test", { ...grant, accessToken: "ghu_takeover" });
		let ended: unknown[] = [];
		let next = new Sessions(storage, true, clock, {
			persistence,
			onRevoked: async (id, end) => void ended.push({ id, ...end }),
		});
		let lastRefusedAmong = storage.githubRefusals.lastRefusedAmong.bind(storage.githubRefusals);
		let checked = Promise.withResolvers<void>();
		let answer = Promise.withResolvers<void>();
		storage.githubRefusals.lastRefusedAmong = async (...args) => {
			storage.githubRefusals.lastRefusedAmong = lastRefusedAmong;
			let result = await lastRefusedAmong(...args);
			checked.resolve();
			await answer.promise;
			return result;
		};
		let restoring = next.restoreSealed();
		await checked.promise;
		let at = clock();
		expect(await storage.githubRefusals.refuse("U_test", at, at)).toBe(true);
		await next.revokedAtGitHub("U_test", at, at);
		advance(1_000);
		await storage.githubRefusals.signedIn("U_test", clock());
		answer.resolve();
		await restoring;
		expect(next.isLive(issued.id)).toBe(false);
		expect(await next.inspect(issued.id)).toBeUndefined();
		await next.recheckRefusals();
		await next.refusalEnds();
		expect(ended).toContainEqual({
			id: issued.id,
			userId: "U_test",
			because: "refused",
			before: at,
		});
		expect(next.isLive(issued.id)).toBe(false);
	});

	it("never runs takeover admission or refresh on a restored sign-in denied by a concurrent refusal, and checks a kept one once reconciled", async () => {
		let { storage, clock, advance } = await fixture();
		let writer = new Sessions(storage, true, clock, { persistence });
		let deleted = await writer.issue("U_test", { ...grant, accessToken: "ghu_deleted" });
		let at = clock();
		expect(await storage.githubRefusals.refuse("U_test", at, at)).toBe(true);
		advance(1_000);
		let kept = await writer.issue("U_test", { ...grant, accessToken: "ghu_kept" });
		let authorized: string[] = [];
		let refreshed = 0;
		let next = new Sessions(storage, true, clock, {
			persistence,
			authorize: async (_user, token) => {
				authorized.push(token);
				return true;
			},
			refresh: async () => {
				refreshed++;
				return { ...grant, accessToken: "ghu_should_not_refresh" };
			},
		});
		// Pause takeover's refusal read while a redelivery of the earlier refusal runs.
		let lastRefusedAmong = storage.githubRefusals.lastRefusedAmong.bind(storage.githubRefusals);
		let checked = Promise.withResolvers<void>();
		let answer = Promise.withResolvers<void>();
		storage.githubRefusals.lastRefusedAmong = async (...args) => {
			storage.githubRefusals.lastRefusedAmong = lastRefusedAmong;
			let result = await lastRefusedAmong(...args);
			checked.resolve();
			await answer.promise;
			return result;
		};
		let restoring = next.restoreSealed();
		await checked.promise;
		await next.revokedAtGitHub("U_test", at, at);
		answer.resolve();
		await restoring;
		await next.vetted();
		// While denied, admission was never asked, no refresh started, and kept stays unvetted.
		expect(authorized).toEqual([]);
		expect(refreshed).toBe(0);
		expect(next.isLive(kept.id)).toBe(false);
		expect(next.signedIn("U_test")).toBe(false);
		// Once the recheck reconciles storage, the kept login is vetted and served.
		await next.recheckRefusals();
		await next.refusalEnds();
		await next.vetted();
		expect(authorized).toEqual(["ghu_kept"]);
		expect(refreshed).toBe(0);
		expect(next.isLive(kept.id)).toBe(true);
		expect(next.signedIn("U_test")).toBe(true);
		expect((await next.forUser("U_test"))?.session.id).toBe(kept.id);
		expect(next.isLive(deleted.id)).toBe(false);
	});

	it("never sends a deleted sign-in's token to takeover admission or refresh when a refusal removes it during restore", async () => {
		let { storage, clock, advance } = await fixture();
		let writer = new Sessions(storage, true, clock, { persistence });
		let issued = await writer.issue("U_test", {
			...grant,
			accessToken: "ghu_gone",
			accessExpiresIn: 60,
		});
		let authorized: string[] = [];
		let refreshed = 0;
		let next = new Sessions(storage, true, clock, {
			persistence,
			authorize: async (_user, token) => {
				authorized.push(token);
				return true;
			},
			refresh: async () => {
				refreshed++;
				return { ...grant, accessToken: "ghu_gone_refreshed" };
			},
		});
		let lastRefusedAmong = storage.githubRefusals.lastRefusedAmong.bind(storage.githubRefusals);
		let checked = Promise.withResolvers<void>();
		let answer = Promise.withResolvers<void>();
		storage.githubRefusals.lastRefusedAmong = async (...args) => {
			storage.githubRefusals.lastRefusedAmong = lastRefusedAmong;
			let result = await lastRefusedAmong(...args);
			checked.resolve();
			await answer.promise;
			return result;
		};
		let restoring = next.restoreSealed();
		await checked.promise;
		let at = clock();
		expect(await storage.githubRefusals.refuse("U_test", at, at)).toBe(true);
		await next.revokedAtGitHub("U_test", at, at);
		advance(1_000);
		await storage.githubRefusals.signedIn("U_test", clock());
		answer.resolve();
		await restoring;
		await next.vetted();
		expect(authorized).toEqual([]);
		expect(refreshed).toBe(0);
		await next.recheckRefusals();
		await next.refusalEnds();
		await next.vetted();
		expect(authorized).toEqual([]);
		expect(refreshed).toBe(0);
		expect(next.isLive(issued.id)).toBe(false);
	});

	it("never calls authorize after refresh when a refusal retired the sign-in before freshness returned", async () => {
		let { storage, clock } = await fixture();
		let authorized: string[] = [];
		let sessions = new Sessions(storage, true, clock, {
			persistence,
			authorize: async (_user, token) => {
				authorized.push(token);
				return true;
			},
			refresh: async () => ({
				...grant,
				accessToken: "ghu_rotated_then_retired",
				refreshToken: "ghr_rotated_then_retired",
			}),
		});
		let issued = await sessions.issue("U_test", {
			...grant,
			accessToken: "ghu_expiring",
			accessExpiresIn: 60,
		});
		// Right before #rotateOnce returns the replacement, a refusal retires the login from memory.
		let settle = storage.githubRefusals.settle.bind(storage.githubRefusals);
		storage.githubRefusals.settle = async (...args) => {
			storage.githubRefusals.settle = settle;
			let result = await settle(...args);
			let at = clock();
			expect(await storage.githubRefusals.refuse("U_test", at, at)).toBe(true);
			await sessions.revokedAtGitHub("U_test", at, at);
			return result;
		};
		expect(await sessions.resolve(issued.id)).toBeUndefined();
		expect(authorized).toEqual([]);
		expect(sessions.isLive(issued.id)).toBe(false);
	});

	it("never dispatches a provider refresh when a refusal delete begins after the refresh claimed its token", async () => {
		let { storage, clock } = await fixture();
		let refreshed = 0;
		let sessions = new Sessions(storage, true, clock, {
			persistence,
			refresh: async () => {
				refreshed++;
				return { ...grant, accessToken: "ghu_should_not_dispatch" };
			},
		});
		let issued = await sessions.issue("U_test", {
			...grant,
			accessToken: "ghu_expiring",
			accessExpiresIn: 60,
		});
		// Pause right after the refresh records its claim, before whileStill's final check dispatches.
		let present = storage.sessions.present.bind(storage.sessions);
		let claimed = Promise.withResolvers<void>();
		let resumeClaim = Promise.withResolvers<void>();
		storage.sessions.present = async (...args) => {
			storage.sessions.present = present;
			let ok = await present(...args);
			claimed.resolve();
			await resumeClaim.promise;
			return ok;
		};
		let resolving = sessions.resolve(issued.id);
		await claimed.promise;
		// A refusal delete starts while the claim answer is in flight, leaving the person denied.
		let at = clock();
		expect(await storage.githubRefusals.refuse("U_test", at, at)).toBe(true);
		let remove = storage.sessions.deleteRefusedOf.bind(storage.sessions);
		let deleting = Promise.withResolvers<void>();
		let finishDelete = Promise.withResolvers<void>();
		storage.sessions.deleteRefusedOf = async (...args) => {
			storage.sessions.deleteRefusedOf = remove;
			deleting.resolve();
			await finishDelete.promise;
			return remove(...args);
		};
		let ending = sessions.revokedAtGitHub("U_test", at, at);
		await deleting.promise;
		// The claim resolves while the refusal delete is still in flight: no refresh may dispatch.
		resumeClaim.resolve();
		expect(await resolving).toBeUndefined();
		expect(refreshed).toBe(0);
		expect(await storage.credentialForms.custody()).toEqual([]);
		finishDelete.resolve();
		await ending;
		expect(sessions.isLive(issued.id)).toBe(false);
	});

	it("serves nothing of a sign-in stored while an end of its person was already deleting, once that delete removed it", async () => {
		let { storage, clock } = await fixture();
		let sessions = new Sessions(storage, true, clock, { persistence });
		let at = clock();
		expect(await storage.githubRefusals.refuse("U_test", at, at)).toBe(true);
		// The refusal's end begins, and its delete waits a moment.
		let remove = storage.sessions.deleteRefusedOf;
		let asked = Promise.withResolvers<void>();
		let go = Promise.withResolvers<void>();
		storage.sessions.deleteRefusedOf = async (...args) => {
			storage.sessions.deleteRefusedOf = remove;
			asked.resolve();
			await go.promise;
			return remove(...args);
		};
		let ending = sessions.revokedAtGitHub("U_test", at, at);
		await asked.promise;
		// A sign-in's row is stored meanwhile, and its answer is slow to come back.
		let create = storage.sessions.create;
		let created = Promise.withResolvers<void>();
		let answer = Promise.withResolvers<void>();
		storage.sessions.create = async (...args) => {
			storage.sessions.create = create;
			await create(...args);
			created.resolve();
			await answer.promise;
		};
		let signingIn = sessions.issue("U_test", { ...grant, accessToken: "ghu_late" });
		await created.promise;
		// The delete removes it, and is answered before the sign-in's own answer.
		go.resolve();
		await ending;
		answer.resolve();
		let late = await signingIn;
		expect(await storage.sessions.get(late.id, clock())).toBeUndefined();
		expect(sessions.isLive(late.id)).toBe(false);
		expect(await sessions.inspect(late.id)).toBeUndefined();
		await sessions.recheckRefusals();
		await sessions.refusalEnds();
		expect(sessions.isLive(late.id)).toBe(false);
		expect(await sessions.inspect(late.id)).toBeUndefined();
	});

	it("serves nothing of their sign-ins after a delete that got no answer though an end begun before it is answered later", async () => {
		let { storage, sessions, clock, advance } = await fixture();
		let at = clock();
		expect(await storage.githubRefusals.refuse("U_test", at, at)).toBe(true);
		advance(1_000);
		let later = await sessions.issue("U_test", { ...grant, accessToken: "ghu_later" });
		advance(1_000);
		expect(await storage.githubRefusals.refuse("U_test", clock(), clock())).toBe(true);
		// The first refusal's delivery keeps the later sign-in, and its answer is slow; the recheck's end
		// deletes it then, and its answer is lost.
		let remove = storage.sessions.deleteRefusedOf;
		let asked = Promise.withResolvers<void>();
		let go = Promise.withResolvers<void>();
		storage.sessions.deleteRefusedOf = async (...args) => {
			storage.sessions.deleteRefusedOf = async (...args) => {
				storage.sessions.deleteRefusedOf = remove;
				await remove(...args);
				throw new Error("the connection ended");
			};
			let result = await remove(...args);
			asked.resolve();
			await go.promise;
			return result;
		};
		let delivery = sessions.revokedAtGitHub("U_test", at, at);
		await asked.promise;
		await expect(sessions.revokedAtGitHub("U_test", clock())).rejects.toThrow();
		expect(await storage.sessions.get(later.id, clock())).toBeUndefined();
		go.resolve();
		await delivery;
		expect(sessions.isLive(later.id)).toBe(false);
		expect(await sessions.inspect(later.id)).toBeUndefined();
	});

	it("can't say whether GitHub takes a sign-in storage keeps but can't open, nor one that changed while asked", async () => {
		let { storage, issued, clock } = await fixture();
		let asked = Promise.withResolvers<void>();
		let answer = Promise.withResolvers<void>();
		let asking = new Sessions(storage, true, clock, {
			persistence,
			checkToken: async () => {
				asked.resolve();
				await answer.promise;
				return false;
			},
		});
		let checking = asking.authorization("U_test");
		await asked.promise;
		// Rotated elsewhere while GitHub answers about the token it had.
		let stored = (await storage.sessions.get(issued.id, clock()))!;
		await storage.sessions.rotate(issued.id, stored.credentials!.revision, {
			...stored.credentials!,
			revision: stored.credentials!.revision + 1,
		});
		answer.resolve();
		await expect(checking).rejects.toMatchObject({ failure: "unavailable" });

		// A sign-in kept under credentials this deployment can't open.
		await expect(asking.authorization("U_test")).rejects.toMatchObject({
			failure: "unavailable",
		});
	});

	it("keeps when a login's authorization was given, across a takeover and a refresh, so a refusal of it keeps it from being restored", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let sessions = new Sessions(storage, true, clock, {
			persistence,
			refresh: async () => ({
				...grant,
				accessToken: "ghu_refreshed",
				refreshToken: "ghr_refreshed",
			}),
		});
		// Its code was exchanged at 11:59, and its login issued at 12:00.
		let issued = await sessions.issue("U_test", grant, new Date("2026-08-13T11:59:00.000Z"));
		// A takeover holds it, as it was authorized; its token is refreshed there at 13:00.
		let next = new Sessions(storage, true, clock, {
			persistence,
			refresh: async () => ({
				...grant,
				accessToken: "ghu_refreshed",
				refreshToken: "ghr_refreshed",
			}),
		});
		expect(await next.restoreSealed()).toBe(1);
		now = new Date("2026-08-13T13:00:00.000Z");
		let first = true;
		let used = await next.use((await next.forUser("U_test"))!, async token => {
			if (first) {
				first = false;
				throw new GitHubError("Bad credentials", 401);
			}
			return token;
		});
		expect(used.value).toBe("ghu_refreshed");
		// GitHub refused the authorization it was given, at 11:59:30; a newer sign-in lifts that.
		expect(
			await storage.githubRefusals.refuse(
				"U_test",
				new Date("2026-08-13T11:59:30.000Z"),
				new Date("2026-08-13T11:59:30.000Z"),
			),
		).toBe(true);
		now = new Date("2026-08-13T13:01:00.000Z");
		let newer = await next.issue("U_test", { ...grant, accessToken: "ghu_newer" });
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		// The next takeover restores the newer one alone: the refreshed login still rests on 11:59.
		let after = new Sessions(storage, true, clock, { persistence });
		expect(await after.restoreSealed()).toBe(1);
		expect(after.isLive(newer.id)).toBe(true);
		expect(after.isLive(issued.id)).toBe(false);
	});

	it("refuses a sign-in whose code was being exchanged as a pending refusal was recorded, and takes the next one", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let sessions = new Sessions(storage, true, clock, { persistence });
		let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
		await storage.githubRefusals.pend("U_test", now, "GitHub didn't answer");
		// mona's code is being exchanged from 12:01; at 12:02 the pending refusal is recorded, as the
		// pending sweep does when GitHub takes none of her tokens, or a day has passed.
		let exchanging = new Date("2026-08-13T12:01:00.000Z");
		now = new Date("2026-08-13T12:02:00.000Z");
		expect(
			await storage.githubRefusals.refusePending(
				"U_test",
				new Date("2026-08-13T12:00:00.000Z"),
				now,
				lease,
			),
		).toBe(true);
		await expect(sessions.issue("U_test", grant, exchanging)).rejects.toBeInstanceOf(
			AuthorizationEnded,
		);
		expect(await storage.githubRefusals.refusedAt("U_test")).toEqual(now);
		expect(sessions.signedIn("U_test")).toBe(false);
		// The next sign-in rests on an authorization given after the refusal.
		let again = new Date("2026-08-13T12:03:00.000Z");
		now = new Date("2026-08-13T12:03:30.000Z");
		let issued = await sessions.issue("U_test", grant, again);
		expect(sessions.isLive(issued.id)).toBe(true);
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
	});

	it("holds no restored login a refusal recorded while it was opened covers, though a newer sign-in lifted that refusal before it was held", async () => {
		let { storage, sessions, issued, clock, advance } = await fixture();
		advance(1_000);
		// The takeover reads when GitHub last refused mona, finds nothing, and opens her login; as it
		// does, GitHub's refusal of her is recorded, and her newer sign-in lifts it.
		let read = storage.githubRefusals.lastRefusedAt.bind(storage.githubRefusals);
		let newer: { id: string } | undefined;
		storage.githubRefusals.lastRefusedAt = async userId => {
			let before = await read(userId);
			if (!newer) {
				expect(await storage.githubRefusals.refuse(userId, clock(), clock())).toBe(true);
				advance(1_000);
				newer = await sessions.issue(userId, { ...grant, accessToken: "ghu_newer" });
			}
			return before;
		};
		let next = new Sessions(storage, true, clock, { persistence });
		expect(await next.restoreSealed()).toBe(0);
		expect(next.isLive(issued.id)).toBe(false);
		// The next takeover finds her newer login, which rests on an authorization given since.
		let after = new Sessions(storage, true, clock, { persistence });
		expect(await after.restoreSealed()).toBe(1);
		expect(after.isLive(newer!.id)).toBe(true);
		expect(after.isLive(issued.id)).toBe(false);
	});

	it("never takes back a login whose authorization GitHub refused, after a newer sign-in lifted the refusal", async () => {
		let { storage, sessions, issued, request, clock, advance } = await fixture();
		advance(1_000);
		await storage.githubRefusals.refuse("U_test", clock(), clock());
		advance(1_000);
		let newer = await sessions.issue("U_test", { ...grant, accessToken: "ghu_newer" });
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		let next = new Sessions(storage, true, clock, { persistence });
		expect(await next.restoreSealed()).toBe(1);
		expect(next.isLive(newer.id)).toBe(true);
		expect(next.isLive(issued.id)).toBe(false);
		expect(await new Sessions(storage, true, clock, { persistence }).authenticate(request))
			.toBeUndefined();
	});

	it("restores only with the browser proof and never exposes ciphertext in session metadata", async () => {
		let { storage, issued, request, clock } = await fixture();
		let saved = (await storage.sessions.get(issued.id, clock()))!;
		expect(saved.credentials!.secretHash).toHaveLength(32);
		let ciphertext = Buffer.from(saved.credentials!.ciphertext).toString();
		expect(ciphertext).not.toContain(grant.accessToken);
		expect(ciphertext).not.toContain(grant.refreshToken);
		expect(ciphertext).not.toContain(request.headers.get("cookie")!.split(".")[1]!);
		let restarted = new Sessions(storage, true, clock, { persistence });
		expect(await restarted.resolve(issued.id)).toBeUndefined();
		expect(await restarted.forUser("U_test")).toBeUndefined();
		let wrong = new Request(request, {
			headers: {
				cookie: `${restarted.cookieName}=${issued.id}.${Buffer.alloc(32, 8).toString("base64url")}`,
			},
		});
		expect(await restarted.authenticate(wrong)).toBeUndefined();
		expect(await restarted.forUser("U_test")).toBeUndefined();
		let restored = (await restarted.authenticate(request))!;
		expect(restored.access.token).toBe(grant.accessToken);
		expect(restored.session).toEqual({
			id: issued.id,
			userId: "U_test",
			createdAt: clock(),
			expiresAt: issued.expiresAt,
		});
	});

	it("restores a login it keeps sealed, without its browser, for its person's background work alone: a browser request still needs its cookie", async () => {
		let { storage, issued, request, clock } = await fixture();
		// A deploy: the process that takes the writer lease restores what storage keeps.
		let restarted = new Sessions(storage, true, clock, { persistence });
		expect(await restarted.restoreSealed()).toBe(1);
		expect((await restarted.forUser("U_test"))?.access.token).toBe(grant.accessToken);
		expect(restarted.signedIn("U_test")).toBe(true);
		// Nobody reaches the web UI as them without the browser's own cookie.
		let origin = persistence.origin;
		expect(await restarted.authenticate(new Request(`${origin}/api/session`))).toBeUndefined();
		let guessed = new Request(`${origin}/api/session`, {
			headers: {
				cookie: `${restarted.cookieName}=${issued.id}.${Buffer.alloc(32, 8).toString("base64url")}`,
			},
		});
		expect(await restarted.authenticate(guessed)).toBeUndefined();
		expect((await restarted.authenticate(request))?.session.id).toBe(issued.id);
		// Restoring again adds nothing.
		expect(await restarted.restoreSealed()).toBe(0);
	});

	it("counts a restored login signed in only once its person's admission is checked again", async () => {
		let { storage, clock } = await fixture();
		// They were removed from those Chopin admits since they signed in.
		let refused = new Sessions(storage, true, clock, {
			persistence,
			authorize: async () => false,
		});
		expect(await refused.restoreSealed()).toBe(1);
		expect(refused.signedIn("U_test")).toBe(false);
		await refused.vetted();
		expect(refused.signedIn("U_test")).toBe(false);
		expect(await refused.forUser("U_test")).toBeUndefined();

		let again = await fixture();
		let admitted = new Sessions(again.storage, true, again.clock, {
			persistence,
			authorize: async () => true,
		});
		expect(await admitted.restoreSealed()).toBe(1);
		await admitted.vetted();
		expect(admitted.signedIn("U_test")).toBe(true);
	});

	it("restores many logins at once, reading each person once, never more than 16 at a time", async () => {
		let { storage, clock } = await fixture();
		let issuer = new Sessions(storage, true, clock, { persistence });
		for (let index = 0; index < 40; index++) {
			let userId = `U_many_${index}`;
			await storage.users.put({ id: userId, login: `many${index}`, avatarUrl: "", now: clock() });
			await issuer.issue(userId, grant);
			if (index % 2 === 0) await issuer.issue(userId, grant);
		}
		let reading = 0;
		let most = 0;
		let reads = new Map<string, number>();
		let get = storage.users.get.bind(storage.users);
		storage.users.get = async id => {
			reads.set(id, (reads.get(id) ?? 0) + 1);
			most = Math.max(most, ++reading);
			await Bun.sleep(5);
			reading--;
			return get(id);
		};
		let restarted = new Sessions(storage, true, clock, { persistence });
		expect(await restarted.restoreSealed()).toBe(61);
		expect(most).toBeGreaterThan(1);
		expect(most).toBeLessThanOrEqual(16);
		expect(Math.max(...reads.values())).toBe(1);
	});

	it("takes the token the last writer stored when its own refresh token was spent across a hand-over, rather than ending the login", async () => {
		let { storage, issued, clock, advance } = await fixture();
		// GitHub's refresh tokens are single-use: each refresh spends the one it was given.
		let live = new Set([grant.refreshToken]);
		let issuedTokens = 0;
		let refresh = async (refreshToken: string): Promise<GitHubTokenGrant> => {
			if (!live.delete(refreshToken)) {
				throw new GitHubTokenError("GitHub rejected the token refresh", 401, true);
			}
			let next = `ghr_rotated_${++issuedTokens}`;
			live.add(next);
			return { ...grant, accessToken: `ghu_rotated_${issuedTokens}`, refreshToken: next };
		};
		let leaving = new Sessions(storage, true, clock, { persistence, refresh });
		let request = new Request(`${persistence.origin}/api/session`, {
			headers: {
				cookie: `${leaving.cookieName}=${issued.cookie.split(";", 1)[0]!.split("=")[1]}`,
			},
		});
		expect(await leaving.authenticate(request)).toBeDefined();
		// The next writer takes over and restores the login, as it was then.
		let taking = new Sessions(storage, true, clock, { persistence, refresh });
		expect(await taking.restoreSealed()).toBe(1);
		// The leaving writer's refresh, begun before the hand-over, lands after it and is stored.
		advance(grant.accessExpiresIn * 1_000);
		expect((await leaving.forUser("U_test"))?.access.token).toBe("ghu_rotated_1");
		// The taking writer's own refresh token is spent: it reads what was stored and goes on.
		expect((await taking.forUser("U_test"))?.access.token).toBe("ghu_rotated_1");
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		expect(await storage.sessions.get(issued.id, clock())).toBeDefined();
	});

	it("a stopping process waits for a refresh under way to store GitHub's answer before it lets go, so the next writer restores the token GitHub gave", async () => {
		let { storage, issued, clock, advance } = await fixture();
		let answer = Promise.withResolvers<GitHubTokenGrant>();
		let asked = Promise.withResolvers<void>();
		let leaving = new Sessions(storage, true, clock, {
			persistence,
			refresh: () => {
				asked.resolve();
				return answer.promise;
			},
		});
		expect(await leaving.restoreSealed()).toBe(1);
		// Storage takes its time with the answer, too.
		let write = Promise.withResolvers<void>();
		let rotate = storage.sessions.rotate.bind(storage.sessions);
		storage.sessions.rotate = async (...args) => {
			await write.promise;
			return rotate(...args);
		};
		advance(grant.accessExpiresIn * 1_000 - 60_000);
		let using = leaving.forUser("U_test");
		await asked.promise;
		// GitHub has the refresh token: the process is asked to stop.
		leaving.stopRefreshing();
		let settled = false;
		let settling = leaving.settled(5_000).then(all => {
			settled = true;
			return all;
		});
		answer.resolve({ ...grant, accessToken: "ghu_rotated", refreshToken: "ghr_rotated" });
		await Bun.sleep(5);
		expect(settled).toBe(false);
		write.resolve();
		expect(await settling).toEqual([]);
		expect((await using)?.access.token).toBe("ghu_rotated");
		expect((await storage.sessions.get(issued.id, clock()))?.credentials?.revision).toBe(2);
		let taking = new Sessions(storage, true, clock, { persistence });
		expect(await taking.restoreSealed()).toBe(1);
		expect((await taking.forUser("U_test"))?.access.token).toBe("ghu_rotated");
	});

	it("a stopping process waits for a refresh under way only so long, and names the sign-in it gave up on", async () => {
		let { storage, issued, clock, advance } = await fixture();
		let asked = Promise.withResolvers<void>();
		let leaving = new Sessions(storage, true, clock, {
			persistence,
			refresh: () => {
				asked.resolve();
				return new Promise<GitHubTokenGrant>(() => {});
			},
		});
		expect(await leaving.settled(0)).toEqual([]);
		expect(await leaving.restoreSealed()).toBe(1);
		advance(grant.accessExpiresIn * 1_000 - 60_000);
		void leaving.forUser("U_test");
		// GitHub has the refresh token: the process is asked to stop.
		await asked.promise;
		leaving.stopRefreshing();
		let started = performance.now();
		expect(await leaving.settled(20)).toEqual([issued.id]);
		expect(performance.now() - started).toBeLessThan(1_000);
	});

	it("a stopping process names a sign-in whose refreshed tokens storage couldn't keep, nor end", async () => {
		let { storage, issued, clock, advance } = await fixture();
		let asked = Promise.withResolvers<void>();
		let leaving = new Sessions(storage, true, clock, {
			persistence,
			refresh: async () => {
				asked.resolve();
				return { ...grant, accessToken: "ghu_rotated", refreshToken: "ghr_rotated" };
			},
		});
		expect(await leaving.restoreSealed()).toBe(1);
		storage.sessions.rotate = async () => {
			throw new Error("database unavailable");
		};
		storage.sessions.delete = async () => {
			throw new Error("database unavailable");
		};
		advance(grant.accessExpiresIn * 1_000 - 60_000);
		let using = leaving.forUser("U_test").catch(() => undefined);
		// GitHub has the refresh token: the process is asked to stop.
		await asked.promise;
		leaving.stopRefreshing();
		expect(await leaving.settled(5_000)).toEqual([issued.id]);
		expect(await using).toBeUndefined();
	});

	it("a refresh token the last writer spent, whose answer was never stored, ends that login alone: no refusal is recorded, and the person's other logins keep working", async () => {
		let { storage, clock, advance, github, laptop, phone, writer } = await laptopAndPhone();
		// The leaving writer's refresh of the laptop's login reached GitHub as it stopped, and what
		// GitHub answered was never stored. GitHub refused nobody.
		await github.refresh("ghr_laptop");
		let taking = writer();
		expect(await taking.restoreSealed()).toBe(2);
		// The laptop's access token nears its end, so its next use refreshes it.
		advance(63 * 60_000);
		expect(await taking.resolve(laptop.id)).toBeUndefined();
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		expect(await storage.sessions.get(laptop.id, clock())).toBeUndefined();
		expect(await storage.sessions.get(phone.id, clock())).toBeDefined();
		expect((await taking.resolve(phone.id))?.access.token).toBe("ghu_rotated_1");
		expect(taking.signedIn("U_test")).toBe(true);
		// Spending the laptop's refresh token ended its access token too: only the phone's could say.
		expect(github.checked).toEqual(["ghu_rotated_1"]);
	});

	it("a login that ends alone, its refresh token refused while GitHub takes another of the person's, ends the apps it approved, and the other's stay", async () => {
		let { storage, clock, advance, github, laptop, phone, writer } = await laptopAndPhone();
		let approve = async (sessionId: string) => {
			let clientId = `chopin_ci_${crypto.randomUUID()}`;
			let id = crypto.randomUUID();
			expect(
				await storage.oauth.approve({
					id,
					userId: "U_test",
					clientId,
					resource: "https://chopin.test/mcp",
					scopes: ["documents:read"],
					sessionId,
					createdAt: clock(),
					codeHash: crypto.getRandomValues(new Uint8Array(32)),
					codeChallenge: "challenge",
					redirectUri: "",
					codeExpiresAt: new Date(clock().getTime() + 60_000),
					generation: 0,
					usedAt: clock(),
				}, {
					id: clientId,
					name: "Example app",
					redirectUris: [],
					createdAt: clock(),
					usedAt: clock(),
				}),
			).toBe(true);
			expect(await storage.oauth.redeem(id, clock())).toBe(true);
			return async () => (await storage.oauth.grant(id))?.endedAt !== undefined;
		};
		let [laptopApp, phoneApp] = [await approve(laptop.id), await approve(phone.id)];
		await github.refresh("ghr_laptop");
		let taking = writer();
		expect(await taking.restoreSealed()).toBe(2);
		advance(63 * 60_000);
		expect(await taking.resolve(laptop.id)).toBeUndefined();
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		expect(await storage.sessions.get(phone.id, clock())).toBeDefined();
		expect(await laptopApp()).toBe(true);
		expect(await phoneApp()).toBe(false);
		// Its browser's later sign-out finds no login to end, and nothing it approved is left working.
		expect(await storage.oauth.list("U_test")).toHaveLength(1);
	});

	it("GitHub revoking the person's authorization still ends every login of theirs and records the refusal", async () => {
		let { storage, clock, advance, github, laptop, phone, writer } = await laptopAndPhone();
		let taking = writer();
		expect(await taking.restoreSealed()).toBe(2);
		github.revokeAuthorization();
		advance(63 * 60_000);
		expect(await taking.resolve(laptop.id)).toBeUndefined();
		expect(await storage.githubRefusals.refusedAt("U_test")).toEqual(clock());
		expect(await storage.sessions.get(laptop.id, clock())).toBeUndefined();
		expect(await storage.sessions.get(phone.id, clock())).toBeUndefined();
		expect(await taking.resolve(phone.id)).toBeUndefined();
		expect(github.checked).toEqual(["ghu_rotated_1"]);
	});

	it("asks GitHub about another login with the newer token the last writer stored for it after this process restored it", async () => {
		let { storage, clock, advance, github, laptop, phone, writer } = await laptopAndPhone();
		let taking = writer();
		expect(await taking.restoreSealed()).toBe(2);
		// Still serving, the leaving writer refreshes the phone's tokens after a request with them was
		// answered 401, and stores them; then it stops while refreshing the laptop's, answer lost.
		let leaving = new Sessions(storage, true, clock, { persistence, refresh: github.refresh });
		expect(await leaving.restoreSealed()).toBe(2);
		let answered = await leaving.use((await leaving.resolve(phone.id))!, async token => {
			if (token === "ghu_rotated_1") throw new GitHubError("Bad credentials", 401);
			return token;
		});
		expect(answered.value).toBe("ghu_rotated_2");
		await github.refresh("ghr_laptop");
		advance(63 * 60_000);
		expect(await taking.resolve(laptop.id)).toBeUndefined();
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		expect(github.checked).toEqual(["ghu_rotated_2"]);
		expect((await taking.resolve(phone.id))?.access.token).toBe("ghu_rotated_2");
	});

	it("records the refusal when GitHub revoked the person's authorization and two of their logins are refreshed at once", async () => {
		let { storage, clock, advance, github, laptop, phone, writer } = await laptopAndPhone();
		let taking = writer();
		expect(await taking.restoreSealed()).toBe(2);
		github.revokeAuthorization();
		// Both access tokens near their end, so both are refreshed together.
		advance(8 * 60 * 60 * 1_000 - 60_000);
		expect(await Promise.all([taking.resolve(laptop.id), taking.resolve(phone.id)]))
			.toEqual([undefined, undefined]);
		expect(await storage.githubRefusals.refusedAt("U_test")).toEqual(clock());
		expect(await storage.sessions.get(laptop.id, clock())).toBeUndefined();
		expect(await storage.sessions.get(phone.id, clock())).toBeUndefined();
	});

	it("leaves a login another writer rotated as it is, asking GitHub nothing, ending nothing and recording nothing, where storage can't say whether a newer one was kept", async () => {
		for (
			let unsure of [
				"storage can't be read",
				"storage keeps a revision this process can't open",
			] as const
		) {
			let storage = new MemoryStorage();
			let now = new Date("2026-08-13T12:00:00.000Z");
			let clock = () => now;
			await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
			let github = new GitHubTokens();
			let leaving = new Sessions(storage, true, clock, { persistence, refresh: github.refresh });
			let laptop = await leaving.issue("U_test", github.grant("laptop"));
			let asked = 0;
			let taking = new Sessions(storage, true, clock, {
				persistence,
				refresh: refreshToken => {
					asked++;
					return github.refresh(refreshToken);
				},
				checkToken: github.checkToken,
			});
			expect(await taking.restoreSealed()).toBe(1);
			// The leaving writer refreshes the laptop's tokens and stores them after the next writer
			// restored the login.
			now = new Date(now.getTime() + grant.accessExpiresIn * 1_000 - 60_000);
			expect((await leaving.resolve(laptop.id))?.access.token).toBe("ghu_rotated_1");
			let get = storage.sessions.get.bind(storage.sessions);
			if (unsure === "storage can't be read") {
				storage.sessions.get = async () => {
					throw new StorageError("unavailable", "database unavailable");
				};
			} else {
				let kept = (await get(laptop.id, clock()))!.credentials!;
				expect(
					await storage.sessions.rotate(laptop.id, kept.revision, {
						...kept,
						revision: kept.revision + 1,
						ciphertext: new Uint8Array(64),
					}),
				).toBe(true);
			}
			// Its token serves while it lasts, and its spent refresh token goes nowhere.
			expect((await taking.resolve(laptop.id))?.access.token).toBe("ghu_laptop");
			expect({ unsure, asked, refused: await storage.githubRefusals.refusedAt("U_test") })
				.toEqual({ unsure, asked: 0, refused: undefined });
			expect(await get(laptop.id, clock())).toBeDefined();
			if (unsure === "storage can't be read") {
				// Storage answers again: the login goes on with what the leaving writer stored.
				storage.sessions.get = get;
				expect((await taking.resolve(laptop.id))?.access.token).toBe("ghu_rotated_1");
			}
		}
	});

	it("takes the token the last writer stored once its renewal's write lands, rather than presenting the token it spent", async () => {
		let { storage, clock, advance, github, laptop, phone, writer } = await laptopAndPhone();
		let taking = writer();
		expect(await taking.restoreSealed()).toBe(2);
		let leaving = new Sessions(storage, true, clock, { persistence, refresh: github.refresh });
		expect(await leaving.restoreSealed()).toBe(2);
		let rotate = storage.sessions.rotate.bind(storage.sessions);
		let write = Promise.withResolvers<void>();
		storage.sessions.rotate = async (...args) => {
			await write.promise;
			return rotate(...args);
		};
		advance(63 * 60_000);
		// GitHub spends the laptop's refresh token for the leaving writer, whose write waits.
		let leavingUse = leaving.resolve(laptop.id);
		await Bun.sleep(1);
		// Presented by that renewal, it is presented nowhere else: the token held serves meanwhile.
		expect((await taking.resolve(laptop.id))?.access.token).toBe("ghu_laptop");
		write.resolve();
		storage.sessions.rotate = rotate;
		await leavingUse;
		expect((await taking.resolve(laptop.id))?.access.token).toBe("ghu_rotated_2");
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		expect(await storage.sessions.get(laptop.id, clock())).toBeDefined();
		expect(await storage.sessions.get(phone.id, clock())).toBeDefined();
	});

	it("ends the refused login alone when another sign-in GitHub refused gets a newer revision from the last writer while GitHub is asked, so its refusal is never taken as the person's", async () => {
		let leaving: Sessions | undefined;
		let { storage, clock, advance, github, laptop, phone, writer } = await laptopAndPhone({
			// While GitHub is asked about the phone, the last writer refreshes the phone and stores it.
			checkToken: async token => {
				let used = await leaving!.use((await leaving!.resolve(phone.id))!, async current => {
					if (current === "ghu_rotated_1") throw new GitHubError("Bad credentials", 401);
					return current;
				});
				expect(used.value).toBe("ghu_rotated_3");
				return github.checkToken(token);
			},
		});
		leaving = new Sessions(storage, true, clock, { persistence, refresh: github.refresh });
		expect(await leaving.restoreSealed()).toBe(2);
		let taking = writer();
		expect(await taking.restoreSealed()).toBe(2);
		await github.refresh("ghr_laptop");
		advance(63 * 60_000);
		expect(await taking.resolve(laptop.id)).toBeUndefined();
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		expect((await taking.resolve(phone.id))?.access.token).toBe("ghu_rotated_3");
	});

	it("keeps another sign-in GitHub refused as it was where a later one changed while GitHub was asked, ending only the refused login", async () => {
		let leaving: Sessions | undefined;
		let { storage, clock, advance, github, laptop, phone } = await laptopAndPhone();
		leaving = new Sessions(storage, true, clock, { persistence, refresh: github.refresh });
		advance(60_000);
		let tablet = await leaving.issue("U_test", github.grant("tablet"));
		expect(await leaving.restoreSealed()).toBe(2);
		let taking = new Sessions(storage, true, clock, {
			persistence,
			refresh: github.refresh,
			// GitHub refuses the tablet's token; while it is asked about the phone's, the last writer
			// refreshes the phone and stores it.
			checkToken: async token => {
				if (token === "ghu_rotated_1") {
					await leaving!.use((await leaving!.resolve(phone.id))!, async current => {
						if (current === "ghu_rotated_1") throw new GitHubError("Bad credentials", 401);
						return current;
					});
				}
				return github.checkToken(token);
			},
		});
		expect(await taking.restoreSealed()).toBe(3);
		for (let name of ["laptop", "tablet"]) await github.refresh(`ghr_${name}`);
		advance(62 * 60_000);
		expect(await taking.resolve(laptop.id)).toBeUndefined();
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		// The tablet, kept as GitHub was asked about it, isn't ended with the laptop.
		expect((await storage.sessions.get(tablet.id, clock()))?.credentials?.revision).toBe(2);
		expect(await taking.resolve(tablet.id)).toBeDefined();
		expect((await taking.resolve(phone.id))?.access.token).toBe("ghu_rotated_4");
	});

	it("keeps the sign-ins it reserved at the revision storage keeps where reserving a later one fails, so their next refresh lands", async () => {
		let { storage, clock, advance, github, laptop, phone } = await laptopAndPhone();
		let leaving = new Sessions(storage, true, clock, { persistence, refresh: github.refresh });
		advance(60_000);
		let tablet = await leaving.issue("U_test", github.grant("tablet"));
		let taking = new Sessions(storage, true, clock, {
			persistence,
			refresh: github.refresh,
			// GitHub answers that it doesn't know the tablet's and the phone's tokens, wrongly for the tablet.
			checkToken: async () => false,
		});
		expect(await taking.restoreSealed()).toBe(3);
		await github.refresh("ghr_laptop");
		// Storage takes the laptop's and the tablet's reservations, then fails.
		let rotate = storage.sessions.rotate.bind(storage.sessions);
		let reserved = 0;
		storage.sessions.rotate = async (...args) => {
			if (++reserved === 3) throw new StorageError("unavailable", "database unavailable");
			return rotate(...args);
		};
		advance(62 * 60_000);
		await expect(taking.resolve(laptop.id)).rejects.toBeInstanceOf(StorageError);
		storage.sessions.rotate = rotate;
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		// The tablet's tokens are good: its next refresh lands at the revision after its reservation.
		let used = await taking.use((await taking.resolve(tablet.id))!, async token => {
			if (token === "ghu_tablet") throw new GitHubError("Bad credentials", 401);
			return token;
		});
		expect(used.value).toBe("ghu_rotated_3");
		expect((await storage.sessions.get(tablet.id, clock()))?.credentials?.revision).toBe(3);
		expect(await storage.sessions.get(phone.id, clock())).toBeDefined();
		// So is the laptop: asked again, its refused refresh token ends it, rather than its reservation
		// passing for a newer revision the last writer stored.
		expect(await taking.resolve(laptop.id)).toBeUndefined();
	});

	it("keeps the other sign-ins it reserved at the revision storage keeps where the lease passes before the refusal is recorded", async () => {
		let { storage, clock, advance, github, laptop, phone } = await laptopAndPhone();
		let first = (await storage.leases.acquire("writer", "deciding", 60_000))!;
		let taking: Sessions = new Sessions(storage, true, clock, {
			persistence,
			refresh: github.refresh,
			// GitHub answers that it doesn't know the phone's token, wrongly.
			checkToken: async () => false,
			writer: () => true,
			lease: () => first,
		});
		expect(await taking.restoreSealed()).toBe(2);
		await github.refresh("ghr_laptop");
		// The lease passes to the next writer just after the phone is reserved.
		let rotate = storage.sessions.rotate.bind(storage.sessions);
		let reserved = 0;
		storage.sessions.rotate = async (...args) => {
			let moved = await rotate(...args);
			if (args[3] && ++reserved === 2) {
				expect(await storage.leases.release(first)).toBe(true);
				await storage.leases.acquire("writer", "taking", 60_000);
			}
			return moved;
		};
		advance(63 * 60_000);
		await expect(taking.resolve(laptop.id)).rejects.toMatchObject({ failure: "unavailable" });
		storage.sessions.rotate = rotate;
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		// The phone's tokens are good: its next refresh lands at the revision after its reservation.
		let used = await taking.use((await taking.resolve(phone.id))!, async token => {
			if (token === "ghu_rotated_1") throw new GitHubError("Bad credentials", 401);
			return token;
		});
		expect(used.value).toBe("ghu_rotated_3");
		expect((await storage.sessions.get(phone.id, clock()))?.credentials?.revision).toBe(4);
	});

	it("the next writer presents nothing a leaving writer's renewal presented, and takes that renewal's write once it lands", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let github = new GitHubTokens();
		let asked: string[] = [];
		let refresh = (refreshToken: string) => {
			asked.push(refreshToken);
			return github.refresh(refreshToken);
		};
		let leaving = new Sessions(storage, true, clock, { persistence, refresh });
		let laptop = await leaving.issue("U_test", github.grant("laptop"));
		let taking = new Sessions(storage, true, clock, {
			persistence,
			refresh,
			checkToken: github.checkToken,
		});
		expect(await taking.restoreSealed()).toBe(1);
		let rotate = storage.sessions.rotate.bind(storage.sessions);
		let write = Promise.withResolvers<void>();
		now = new Date(now.getTime() + grant.accessExpiresIn * 1_000 - 60_000);
		storage.sessions.rotate = async (...args) => {
			await write.promise;
			return rotate(...args);
		};
		// GitHub spends the laptop's refresh token for the leaving writer, whose write waits.
		let leavingUse = leaving.resolve(laptop.id);
		await Bun.sleep(1);
		// The next writer presents it nowhere: it serves the token it holds meanwhile.
		expect((await taking.resolve(laptop.id))?.access.token).toBe("ghu_laptop");
		expect(asked).toEqual(["ghr_laptop"]);
		// The leaving writer's write lands: the next writer takes it, and ends nothing.
		write.resolve();
		storage.sessions.rotate = rotate;
		expect((await leavingUse as { access: { token: string } } | undefined)?.access.token).toBe(
			"ghu_rotated_1",
		);
		expect((await taking.resolve(laptop.id))?.access.token).toBe("ghu_rotated_1");
		expect(asked).toEqual(["ghr_laptop"]);
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
	});

	it("a process whose writer lease passed, though its own clock hasn't seen it, writes nothing to end a refused login, so the next writer's refresh of it lands", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let github = new GitHubTokens();
		let first = (await storage.leases.acquire("writer", "leaving", 60_000))!;
		let leaving = new Sessions(storage, true, clock, {
			persistence,
			refresh: github.refresh,
			checkToken: github.checkToken,
			writer: () => true,
			lease: () => first,
		});
		let laptop = await leaving.issue("U_test", github.grant("laptop"));
		// The lease passes to the next writer, which restores the login.
		expect(await storage.leases.release(first)).toBe(true);
		let next = (await storage.leases.acquire("writer", "taking", 60_000))!;
		let taking = new Sessions(storage, true, clock, {
			persistence,
			refresh: github.refresh,
			checkToken: github.checkToken,
			lease: () => next,
		});
		expect(await taking.restoreSealed()).toBe(1);
		now = new Date(now.getTime() + grant.accessExpiresIn * 1_000 - 60_000);
		// The next writer's refresh reaches GitHub, and its write waits.
		let write = Promise.withResolvers<void>();
		let rotate = storage.sessions.rotate.bind(storage.sessions);
		storage.sessions.rotate = async (...args) => {
			if (!args[3]) await write.promise;
			return rotate(...args);
		};
		let takingUse = taking.resolve(laptop.id);
		await Bun.sleep(1);
		// The leaving process finds the laptop's refresh token presented by the next writer's renewal,
		// whose answer isn't stored yet: it presents it nowhere, and serves the token it holds.
		expect((await leaving.resolve(laptop.id))?.access.token).toBe("ghu_laptop");
		write.resolve();
		expect((await takingUse)?.access.token).toBe("ghu_rotated_1");
		expect((await storage.sessions.get(laptop.id, clock()))?.credentials?.revision).toBe(2);
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
	});

	it("records no refusal, and ends nothing person-wide, where the writer lease passes before the refusal is recorded", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let github = new GitHubTokens();
		let first = (await storage.leases.acquire("writer", "deciding", 60_000))!;
		let deciding = new Sessions(storage, true, clock, {
			persistence,
			refresh: github.refresh,
			checkToken: github.checkToken,
			writer: () => true,
			lease: () => first,
		});
		let laptop = await deciding.issue("U_test", github.grant("laptop"));
		github.revokeAuthorization();
		// The lease passes to the next writer just after the refused login is reserved.
		let rotate = storage.sessions.rotate.bind(storage.sessions);
		storage.sessions.rotate = async (...args) => {
			let moved = await rotate(...args);
			if (args[3]) {
				expect(await storage.leases.release(first)).toBe(true);
				await storage.leases.acquire("writer", "taking", 60_000);
			}
			return moved;
		};
		now = new Date(now.getTime() + grant.accessExpiresIn * 1_000 - 60_000);
		await expect(deciding.resolve(laptop.id)).rejects.toMatchObject({ failure: "unavailable" });
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		expect(await storage.sessions.get(laptop.id, clock())).toBeDefined();
	});

	it("asks GitHub about at most three other logins of a person, newest first, and with one left unasked ends the refused login alone", async () => {
		let { storage, clock, advance, github, laptop, phone, writer } = await laptopAndPhone();
		let leaving = new Sessions(storage, true, clock, { persistence, refresh: github.refresh });
		for (let name of ["tablet", "desktop", "studio"]) {
			advance(60_000);
			await leaving.issue("U_test", github.grant(name));
		}
		let taking = writer();
		expect(await taking.restoreSealed()).toBe(5);
		// The leaving writer lost what GitHub answered for the laptop and the three newest: only the
		// phone, the oldest, still holds tokens GitHub takes.
		for (let name of ["laptop", "tablet", "desktop", "studio"]) await github.refresh(`ghr_${name}`);
		advance(60 * 60_000);
		expect(await taking.resolve(laptop.id)).toBeUndefined();
		expect(github.checked).toEqual(["ghu_studio", "ghu_desktop", "ghu_tablet"]);
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		expect((await taking.resolve(phone.id))?.access.token).toBe("ghu_rotated_1");
	});

	it("records GitHub refusing a person from three other logins it refused, though they signed in on those after the refused one", async () => {
		let { storage, clock, advance, github, laptop, writer } = await laptopAndPhone();
		let leaving = new Sessions(storage, true, clock, { persistence, refresh: github.refresh });
		for (let name of ["tablet", "desktop"]) {
			advance(60_000);
			await leaving.issue("U_test", github.grant(name));
		}
		let taking = writer();
		expect(await taking.restoreSealed()).toBe(4);
		github.revokeAuthorization();
		advance(60 * 60_000);
		expect(await taking.resolve(laptop.id)).toBeUndefined();
		expect(github.checked).toEqual(["ghu_desktop", "ghu_tablet", "ghu_rotated_1"]);
		expect(await storage.githubRefusals.refusedAt("U_test")).toEqual(clock());
		expect(await storage.sessions.sealed(clock())).toEqual([]);
	});

	it("a refusal another process records ends every login of that person this process holds at its next recheck, recording nothing again", async () => {
		let { storage, clock, advance, github, laptop, phone } = await laptopAndPhone();
		let ended: unknown[] = [];
		let taking = new Sessions(storage, true, clock, {
			persistence,
			refresh: github.refresh,
			checkToken: github.checkToken,
			onRevoked: async (id, end) => void ended.push({ id, ...end }),
		});
		expect(await taking.restoreSealed()).toBe(2);
		// Another process learns that GitHub refused mona, and records it.
		let refusedAt = clock();
		expect(await storage.githubRefusals.refuse("U_test", refusedAt, refusedAt)).toBe(true);
		advance(10_000);
		// Until this process reads it, it holds what it held.
		expect(taking.signedIn("U_test")).toBe(true);
		await taking.recheckRefusals();
		await taking.refusalEnds();
		expect(taking.signedIn("U_test")).toBe(false);
		expect(await taking.forUser("U_test")).toBeUndefined();
		expect(await storage.sessions.get(laptop.id, clock())).toBeUndefined();
		expect(await storage.sessions.get(phone.id, clock())).toBeUndefined();
		expect(await storage.githubRefusals.refusedAt("U_test")).toEqual(refusedAt);
		let foundAt = clock();
		expect(
			ended.toSorted((a, b) =>
				String((a as { id: string }).id).localeCompare((b as { id: string }).id)
			),
		)
			.toEqual(
				[laptop.id, phone.id].toSorted().map(id => ({
					id,
					userId: "U_test",
					because: "refused",
					before: foundAt,
				})),
			);
	});

	it("ends here the logins storage deleted for a refusal even where the lease passes just after, and a person whose can't be deleted holds up no other", async () => {
		let { storage, clock, github, laptop, phone } = await laptopAndPhone();
		await storage.users.put({ id: "U_other", login: "hubot", avatarUrl: "", now: clock() });
		let writer = true;
		let ended: string[] = [];
		let taking = new Sessions(storage, true, clock, {
			persistence,
			refresh: github.refresh,
			checkToken: github.checkToken,
			writer: () => writer,
			onRevoked: async (id, end) => {
				expect(end?.because).toBe("refused");
				expect(end?.before).toEqual(clock());
				ended.push(id);
			},
		});
		expect(await taking.restoreSealed()).toBe(2);
		let other = await taking.issue("U_other", github.grant("other"));
		for (let userId of ["U_test", "U_other"]) {
			expect(await storage.githubRefusals.refuse(userId, clock(), clock())).toBe(true);
		}
		let remove = storage.sessions.deleteRefusedOf.bind(storage.sessions);
		storage.sessions.deleteRefusedOf = async (userId, held, options) => {
			// mona's can't be deleted; hubot's are, and then the lease passes.
			if (userId === "U_test") throw new StorageError("unavailable", "database unavailable");
			let gone = await remove(userId, held, options);
			writer = false;
			return gone;
		};
		await taking.recheckRefusals();
		await taking.refusalEnds();
		expect(ended).toEqual([other.id]);
		expect(await taking.resolve(other.id)).toBeUndefined();
		expect(await storage.sessions.get(other.id, clock())).toBeUndefined();
		expect(await storage.sessions.get(laptop.id, clock())).toBeDefined();
		expect(await storage.sessions.get(phone.id, clock())).toBeDefined();
	});

	it("retires every login a refusal ends before telling of any, and one person's stalled end holds up neither their other logins nor the next recheck", async () => {
		let { storage, clock, github, laptop, phone } = await laptopAndPhone();
		let stall = Promise.withResolvers<void>();
		let told: string[] = [];
		let taking = new Sessions(storage, true, clock, {
			persistence,
			refresh: github.refresh,
			checkToken: github.checkToken,
			onRevoked: async id => {
				told.push(id);
				await stall.promise;
			},
		});
		expect(await taking.restoreSealed()).toBe(2);
		expect(await storage.githubRefusals.refuse("U_test", clock(), clock())).toBe(true);
		await taking.recheckRefusals();
		await Bun.sleep(1);
		// Both deleted and out of memory, though telling of them hasn't finished.
		for (let login of [laptop, phone]) {
			expect(taking.isLive(login.id)).toBe(false);
			expect(await taking.inspect(login.id)).toBeUndefined();
			expect(await storage.sessions.get(login.id, clock())).toBeUndefined();
		}
		expect(taking.signedIn("U_test")).toBe(false);
		// The next recheck doesn't wait for it either, nor tells of them again.
		await taking.recheckRefusals();
		stall.resolve();
		await taking.refusalEnds();
		expect(told.toSorted()).toEqual([laptop.id, phone.id].toSorted());
	});

	it("waits, for a stopping process, for the ends a recheck still reading will start", async () => {
		let { storage, clock, github, laptop } = await laptopAndPhone();
		let read = Promise.withResolvers<void>();
		let stall = Promise.withResolvers<void>();
		let told = 0;
		let taking = new Sessions(storage, true, clock, {
			persistence,
			refresh: github.refresh,
			checkToken: github.checkToken,
			onRevoked: async () => {
				await stall.promise;
				told++;
			},
		});
		expect(await taking.restoreSealed()).toBe(2);
		expect(await storage.githubRefusals.refuse("U_test", clock(), clock())).toBe(true);
		let refusedAmong = storage.githubRefusals.refusedAmong.bind(storage.githubRefusals);
		storage.githubRefusals.refusedAmong = async userIds => {
			await read.promise;
			return refusedAmong(userIds);
		};
		let rechecking = taking.recheckRefusals();
		let settled = false;
		let ends = taking.refusalEnds().then(() => {
			settled = true;
		});
		read.resolve();
		await rechecking;
		await Bun.sleep(5);
		expect(await storage.sessions.get(laptop.id, clock())).toBeUndefined();
		expect(settled).toBe(false);
		stall.resolve();
		await ends;
		expect(told).toBe(2);
	});

	it("lets go of a login storage no longer keeps for a refusal, and one whose end can't be told holds up no other", async () => {
		let { storage, clock, github, laptop, phone } = await laptopAndPhone();
		let told: string[] = [];
		let taking = new Sessions(storage, true, clock, {
			persistence,
			refresh: github.refresh,
			checkToken: github.checkToken,
			onRevoked: async id => {
				told.push(id);
				if (id === phone.id) throw new Error("a Planner couldn't be stopped");
			},
		});
		expect(await taking.restoreSealed()).toBe(2);
		expect(await storage.githubRefusals.refuse("U_test", clock(), clock())).toBe(true);
		// Another writer ended the phone's sign-in already.
		expect(await storage.sessions.delete(phone.id)).toBe(true);
		await taking.recheckRefusals();
		await taking.refusalEnds();
		expect(told.toSorted()).toEqual([laptop.id, phone.id].toSorted());
		// Though telling the phone's end failed, nothing here hands out its tokens any more.
		expect(taking.signedIn("U_test")).toBe(false);
		expect(await taking.forUser("U_test")).toBeUndefined();
		expect(taking.token(phone.id, 2)).toBeUndefined();
		expect(await taking.inspect(phone.id)).toBeUndefined();
		expect(await taking.resolve(phone.id)).toBeUndefined();
		expect(await taking.resolve(laptop.id)).toBeUndefined();
		expect(await storage.sessions.get(laptop.id, clock())).toBeUndefined();
	});

	it("ends nothing where the person signs in again between reading their refusal and ending their logins", async () => {
		let { storage, clock, advance, github, laptop, phone } = await laptopAndPhone();
		let taking: Sessions = new Sessions(storage, true, clock, {
			persistence,
			refresh: github.refresh,
			checkToken: github.checkToken,
		});
		expect(await taking.restoreSealed()).toBe(2);
		expect(await storage.githubRefusals.refuse("U_test", clock(), clock())).toBe(true);
		// The refusal is read; then the person signs in on an authorization GitHub gives after it.
		let read = storage.githubRefusals.refusedAmong.bind(storage.githubRefusals);
		let again: { id: string } | undefined;
		storage.githubRefusals.refusedAmong = async userIds => {
			let refused = await read(userIds);
			advance(1);
			again = await taking.issue("U_test", github.grant("again"));
			return refused;
		};
		await taking.recheckRefusals();
		await taking.refusalEnds();
		expect((await taking.resolve(again!.id))?.access.token).toBe("ghu_again");
		// The sign-ins from before stay too: GitHub refuses them at their next use.
		expect(await storage.sessions.get(laptop.id, clock())).toBeDefined();
		expect(await storage.sessions.get(phone.id, clock())).toBeDefined();
	});

	it("records a pending refusal for the person where GitHub can't say whether their authorization stands, and a refresh of another sign-in of theirs ends it", async () => {
		let down = async (): Promise<boolean> => {
			throw new GitHubError("GitHub's token check is unavailable");
		};
		let { storage, clock, advance, github, laptop, phone, writer } = await laptopAndPhone({
			checkToken: down,
		});
		await github.refresh("ghr_laptop");
		let taking = writer();
		expect(await taking.restoreSealed()).toBe(2);
		advance(63 * 60_000);
		expect(await taking.resolve(laptop.id)).toBeUndefined();
		let pending = await storage.githubRefusals.pending("U_test");
		expect(pending?.since).toEqual(clock());
		// What failed is in the log; what is kept says only why it was unsure.
		expect(pending?.cause).toBe("github-unanswered");
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		// The phone's next refresh is GitHub taking their authorization again.
		advance(7 * 60 * 60 * 1_000);
		expect((await taking.resolve(phone.id))?.access.token).toBe("ghu_rotated_3");
		expect(await storage.githubRefusals.pending("U_test")).toBeUndefined();
	});

	it("asks GitHub again about a person whose refusal is pending, ends it where GitHub still takes a token of theirs, and waits longer each time GitHub can't say", async () => {
		let answering = false;
		let asked = 0;
		let { storage, clock, advance, github, phone, writer } = await laptopAndPhone({
			checkToken: async token => {
				asked++;
				if (!answering) throw new GitHubError("GitHub's token check is unavailable");
				return github.checkToken(token);
			},
		});
		let taking = writer();
		expect(await taking.restoreSealed()).toBe(2);
		await storage.githubRefusals.pend("U_test", clock(), "GitHub didn't answer");
		await taking.settlePending();
		expect(asked).toBe(1);
		// Asked again only after a wait.
		await taking.settlePending();
		expect(asked).toBe(1);
		advance(30 * 60_000);
		answering = true;
		await taking.settlePending();
		expect(asked).toBe(2);
		expect(await storage.githubRefusals.pending("U_test")).toBeUndefined();
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		expect((await taking.resolve(phone.id))?.access.token).toBe("ghu_rotated_1");
	});

	it("refreshes a sign-in near its end to ask GitHub about a person whose refusal is pending", async () => {
		let { storage, clock, advance, github, phone, writer } = await laptopAndPhone();
		let taking = writer();
		expect(await taking.restoreSealed()).toBe(2);
		// Both access tokens near their end: none can be asked about as it is.
		advance(8 * 60 * 60 * 1_000 - 60_000);
		await storage.githubRefusals.pend("U_test", clock(), "GitHub didn't answer");
		advance(1);
		await taking.settlePending();
		expect(github.checked).toEqual([]);
		expect(await storage.githubRefusals.pending("U_test")).toBeUndefined();
		expect((await taking.resolve(phone.id))?.access.token).not.toBe("ghu_rotated_1");
	});

	it("records the refusal where the sweep finds GitHub takes none of the person's tokens", async () => {
		let { storage, clock, laptop, phone, github, writer } = await laptopAndPhone();
		let taking = writer();
		expect(await taking.restoreSealed()).toBe(2);
		await storage.githubRefusals.pend("U_test", clock(), "GitHub didn't answer");
		github.revokeAuthorization();
		await taking.settlePending();
		expect(await storage.githubRefusals.refusedAt("U_test")).toEqual(clock());
		expect(await storage.githubRefusals.pending("U_test")).toBeUndefined();
		expect(await storage.sessions.get(laptop.id, clock())).toBeUndefined();
		expect(await storage.sessions.get(phone.id, clock())).toBeUndefined();
	});

	it("records a refusal pending for 24 hours with no answer from GitHub, and ends the person's sign-ins", async () => {
		let { storage, clock, advance, laptop, phone } = await laptopAndPhone();
		// GitHub answers neither a check nor a refresh.
		let taking = new Sessions(storage, true, clock, {
			persistence,
			refresh: async () => {
				throw new GitHubError("GitHub OAuth is unavailable");
			},
			checkToken: async () => {
				throw new GitHubError("GitHub's token check is unavailable");
			},
		});
		expect(await taking.restoreSealed()).toBe(2);
		let since = clock();
		await storage.githubRefusals.pend("U_test", since, "GitHub didn't answer");
		advance(24 * 60 * 60 * 1_000 - 1);
		await taking.settlePending();
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		advance(1);
		await taking.settlePending();
		expect(await storage.githubRefusals.refusedAt("U_test")).toEqual(clock());
		expect(await storage.githubRefusals.pending("U_test")).toBeUndefined();
		expect(await storage.sessions.get(laptop.id, clock())).toBeUndefined();
		expect(await storage.sessions.get(phone.id, clock())).toBeUndefined();
		// Signing in again, on an authorization given after the refusal, is GitHub authorizing them anew.
		advance(1);
		await taking.issue("U_test", grant);
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
	});

	it("records a refusal pending for 24 hours where the person has no sign-in left to ask about", async () => {
		let { storage, clock, advance } = await fixture();
		let taking = new Sessions(storage, true, clock, { persistence });
		await storage.githubRefusals.pend("U_test", clock(), "GitHub didn't answer");
		advance(24 * 60 * 60 * 1_000);
		await taking.settlePending();
		expect(await storage.githubRefusals.refusedAt("U_test")).toEqual(clock());
	});

	it("doesn't record a refusal pending for 24 hours while a refresh of the person's sign-ins is under way: that refresh's answer comes first", async () => {
		let { storage, clock, advance, github, phone } = await laptopAndPhone();
		let answer = Promise.withResolvers<void>();
		let asked = Promise.withResolvers<void>();
		let taking = new Sessions(storage, true, clock, {
			persistence,
			// GitHub answers the phone's refresh late, and nothing else.
			refresh: async token => {
				if (token !== "ghr_rotated_1") throw new GitHubError("GitHub OAuth is unavailable");
				asked.resolve();
				await answer.promise;
				return github.refresh(token);
			},
			checkToken: async () => {
				throw new GitHubError("GitHub's token check is unavailable");
			},
		});
		expect(await taking.restoreSealed()).toBe(2);
		await storage.githubRefusals.pend("U_test", clock(), "GitHub didn't answer");
		advance(24 * 60 * 60 * 1_000);
		let using = taking.resolve(phone.id);
		await asked.promise;
		await taking.settlePending();
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		answer.resolve();
		expect(await using).toBeDefined();
		expect(await storage.githubRefusals.pending("U_test")).toBeUndefined();
		await taking.settlePending();
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
	});

	it("records no pending refusal from asking GitHub before the person signed in again", async () => {
		let { storage, advance, github, laptop, clock } = await laptopAndPhone();
		let taking: Sessions;
		taking = new Sessions(storage, true, clock, {
			persistence,
			refresh: github.refresh,
			// They sign in again while GitHub is being asked, and GitHub doesn't answer.
			checkToken: async () => {
				advance(1);
				await taking.issue("U_test", github.grant("again"));
				throw new GitHubError("GitHub's token check is unavailable");
			},
		});
		expect(await taking.restoreSealed()).toBe(2);
		await github.refresh("ghr_laptop");
		advance(63 * 60_000);
		expect(await taking.resolve(laptop.id)).toBeUndefined();
		expect(await storage.githubRefusals.pending("U_test")).toBeUndefined();
	});

	it("records no refusal for a pending one GitHub answered for after the sweep listed it", async () => {
		let { storage, clock, advance, laptop, phone, writer } = await laptopAndPhone();
		let taking = writer();
		expect(await taking.restoreSealed()).toBe(2);
		let since = clock();
		await storage.githubRefusals.pend("U_test", since, "GitHub didn't answer");
		advance(24 * 60 * 60 * 1_000);
		// A refresh of theirs that GitHub answers lands as the sweep lists what is pending.
		let list = storage.githubRefusals.pendingPeople.bind(storage.githubRefusals);
		storage.githubRefusals.pendingPeople = async () => {
			let listed = await list();
			await storage.githubRefusals.settle("U_test", clock());
			return listed;
		};
		await taking.settlePending();
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		expect(await storage.sessions.get(laptop.id, clock())).toBeDefined();
		expect(await storage.sessions.get(phone.id, clock())).toBeDefined();
	});

	it("leaves a refused login as it is where the pending refusal it would leave can't be recorded", async () => {
		let { storage, clock, advance, github, laptop, phone } = await laptopAndPhone();
		let taking = new Sessions(storage, true, clock, {
			persistence,
			refresh: github.refresh,
			checkToken: async () => {
				throw new GitHubError("GitHub's token check is unavailable");
			},
		});
		expect(await taking.restoreSealed()).toBe(2);
		await github.refresh("ghr_laptop");
		storage.githubRefusals.pend = async () => {
			throw new StorageError("unavailable", "database unavailable");
		};
		advance(63 * 60_000);
		await expect(taking.resolve(laptop.id)).rejects.toBeInstanceOf(StorageError);
		expect((await storage.sessions.get(laptop.id, clock()))?.credentials?.revision).toBe(1);
		expect(await storage.sessions.get(phone.id, clock())).toBeDefined();
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
	});

	it("a refresh whose answer arrives after a refusal became pending ends it only where GitHub was asked after it began", async () => {
		let { storage, clock, advance, github, phone } = await laptopAndPhone();
		let answer = Promise.withResolvers<void>();
		let asked = Promise.withResolvers<void>();
		let taking = new Sessions(storage, true, clock, {
			persistence,
			refresh: async token => {
				asked.resolve();
				await answer.promise;
				return github.refresh(token);
			},
			checkToken: github.checkToken,
		});
		expect(await taking.restoreSealed()).toBe(2);
		advance(8 * 60 * 60 * 1_000 - 60_000);
		let using = taking.resolve(phone.id);
		await asked.promise;
		// The refusal becomes pending after GitHub was asked; its answer arrives later still.
		advance(1_000);
		await storage.githubRefusals.pend("U_test", clock(), "GitHub didn't answer");
		advance(1_000);
		answer.resolve();
		expect(await using).toBeDefined();
		expect(await storage.githubRefusals.pending("U_test")).toBeDefined();
	});

	it("keeps the sign-ins the sweep reserved at the revision storage keeps where recording the refusal fails, so their next refresh lands", async () => {
		let { storage, clock, laptop, phone, github } = await laptopAndPhone();
		let taking = new Sessions(storage, true, clock, {
			persistence,
			refresh: github.refresh,
			// GitHub answers that it knows neither token, wrongly.
			checkToken: async () => false,
		});
		expect(await taking.restoreSealed()).toBe(2);
		await storage.githubRefusals.pend("U_test", clock(), "github-unanswered");
		storage.githubRefusals.refusePending = async () => {
			throw new StorageError("unavailable", "database unavailable");
		};
		await taking.settlePending();
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		for (let login of [laptop, phone]) {
			let used = await taking.use((await taking.resolve(login.id))!, async token => {
				if (token === "ghu_laptop" || token === "ghu_rotated_1") {
					throw new GitHubError("Bad credentials", 401);
				}
				return token;
			});
			expect(used.value).toStartWith("ghu_rotated_");
			expect((await storage.sessions.get(login.id, clock()))?.credentials?.revision).toBe(
				login === laptop ? 3 : 4,
			);
		}
	});

	it("asks GitHub nothing for a person while their refusal, pending 24 hours, is being recorded", async () => {
		let { storage, clock, advance, github, phone } = await laptopAndPhone();
		let refreshed = 0;
		let taking: Sessions = new Sessions(storage, true, clock, {
			persistence,
			refresh: async token => {
				refreshed++;
				return github.refresh(token);
			},
			checkToken: github.checkToken,
		});
		expect(await taking.restoreSealed()).toBe(2);
		await storage.githubRefusals.pend("U_test", clock(), "github-unanswered");
		advance(24 * 60 * 60 * 1_000);
		// A use of the phone's sign-in starts a refresh as the refusal is being recorded.
		let record = storage.githubRefusals.refusePending.bind(storage.githubRefusals);
		let using: Promise<unknown> | undefined;
		storage.githubRefusals.refusePending = async (...args) => {
			using = taking.resolve(phone.id).catch((error: unknown) => error);
			await Bun.sleep(1);
			return record(...args);
		};
		await taking.settlePending();
		let refused = await using;
		expect(refused).toBeInstanceOf(GitHubTokenError);
		expect([(refused as GitHubTokenError).message, (refused as GitHubTokenError).status]).toEqual([
			"GitHub's answer about this person is being recorded",
			503,
		]);
		expect(refreshed).toBe(0);
		expect(await storage.githubRefusals.refusedAt("U_test")).toEqual(clock());
		expect(await storage.sessions.get(phone.id, clock())).toBeUndefined();
	});

	it("a stopping process's sweep asks GitHub about no further person", async () => {
		let { storage, clock, github } = await laptopAndPhone();
		await storage.users.put({ id: "U_other", login: "hubot", avatarUrl: "", now: clock() });
		let asked = 0;
		let first = Promise.withResolvers<void>();
		let held = Promise.withResolvers<void>();
		let taking: Sessions = new Sessions(storage, true, clock, {
			persistence,
			refresh: github.refresh,
			checkToken: async token => {
				if (++asked === 1) {
					first.resolve();
					await held.promise;
				}
				return github.checkToken(token);
			},
		});
		expect(await taking.restoreSealed()).toBe(2);
		await taking.issue("U_other", github.grant("other"));
		await storage.githubRefusals.pend("U_test", clock(), "github-unanswered");
		await storage.githubRefusals.pend(
			"U_other",
			new Date(clock().getTime() + 1),
			"github-unanswered",
		);
		let sweeping = taking.settlePending();
		await first.promise;
		// The process is asked to stop while GitHub is asked about the first person.
		taking.stopRefreshing();
		held.resolve();
		await sweeping;
		expect(asked).toBe(1);
		expect(await storage.githubRefusals.pending("U_other")).toBeDefined();
	});

	it("leaves pending refusals to the writer: a process past its lease asks GitHub nothing", async () => {
		let { storage, clock, advance, github } = await laptopAndPhone();
		let past = new Sessions(storage, true, clock, {
			persistence,
			refresh: github.refresh,
			checkToken: github.checkToken,
			writer: () => false,
		});
		expect(await past.restoreSealed()).toBe(2);
		await storage.githubRefusals.pend("U_test", clock(), "GitHub didn't answer");
		advance(24 * 60 * 60 * 1_000);
		await past.settlePending();
		expect(github.checked).toEqual([]);
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		expect(await storage.githubRefusals.pending("U_test")).toBeDefined();
	});

	it("ends the login alone, recording no refusal, where GitHub can't say whether the person's authorization stands", async () => {
		for (let unsure of ["GitHub can't answer", "the phone's token is near its end"] as const) {
			let down = async (): Promise<boolean> => {
				throw new GitHubError("GitHub's token check is unavailable");
			};
			let { storage, clock, advance, github, laptop, phone, writer } = await laptopAndPhone(
				unsure === "GitHub can't answer" ? { checkToken: down } : {},
			);
			await github.refresh("ghr_laptop");
			let taking = writer();
			expect(await taking.restoreSealed()).toBe(2);
			advance(unsure === "GitHub can't answer" ? 63 * 60_000 : 8 * 60 * 60 * 1_000 - 60_000);
			expect(await taking.resolve(laptop.id)).toBeUndefined();
			expect({ unsure, refused: await storage.githubRefusals.refusedAt("U_test") })
				.toEqual({ unsure, refused: undefined });
			expect(await storage.sessions.get(laptop.id, clock())).toBeUndefined();
			expect(await storage.sessions.get(phone.id, clock())).toBeDefined();
			expect(await taking.resolve(phone.id)).toBeDefined();
			expect(github.checked).toEqual([]);
		}
	});

	it("takes a refused refresh token as GitHub refusing the person when they have no other login to ask GitHub about, as it can't tell a last writer's lost refresh from a revocation", async () => {
		let { storage, issued, clock, advance } = await fixture();
		let github = new GitHubTokens();
		let taking = new Sessions(storage, true, clock, {
			persistence,
			refresh: github.refresh,
			checkToken: github.checkToken,
		});
		expect(await taking.restoreSealed()).toBe(1);
		advance(grant.accessExpiresIn * 1_000 - 60_000);
		expect(await taking.forUser("U_test")).toBeUndefined();
		expect(await storage.githubRefusals.refusedAt("U_test")).toEqual(clock());
		expect(await storage.sessions.get(issued.id, clock())).toBeUndefined();
		expect(github.checked).toEqual([]);
	});

	it("revokes an ended login's GitHub token at GitHub, retrying in the background, whether it was signed out of, expired, or its person is no longer admitted", async () => {
		let revoked: string[] = [];
		let failing = 2;
		let revokeToken = async (token: string) => {
			// GitHub fails twice before it answers.
			if (failing-- > 0) throw new GitHubError("GitHub is unavailable", 502);
			revoked.push(token);
		};
		// Signing out answers at once, whatever GitHub does meanwhile.
		let signedOut = await fixture();
		let sessions = new Sessions(signedOut.storage, true, signedOut.clock, {
			persistence,
			revokeToken,
		});
		expect(await sessions.authenticate(signedOut.request)).toBeDefined();
		expect(await sessions.revoke(signedOut.request)).toBe(signedOut.issued.id);
		expect(revoked).toEqual([]);
		await sessions.revocations();
		expect(revoked).toEqual([grant.accessToken]);

		// It expired, with its access token run out: the refresh token is what is left to end.
		let expired = await fixture();
		let refreshed: string[] = [];
		let ageing = new Sessions(expired.storage, true, expired.clock, {
			persistence,
			revokeToken,
			refresh: async refreshToken => {
				refreshed.push(refreshToken);
				return { ...grant, accessToken: "ghu_last", refreshToken: "ghr_last" };
			},
		});
		expect(await ageing.restoreSealed()).toBe(1);
		expired.advance(expired.issued.expiresAt.getTime() - expired.clock().getTime());
		await ageing.cleanupExpired();
		await ageing.revocations();
		expect(refreshed).toEqual([grant.refreshToken]);
		expect(revoked).toEqual([grant.accessToken, "ghu_last"]);

		// Its person is no longer admitted.
		let removed = await fixture();
		let vetting = new Sessions(removed.storage, true, removed.clock, {
			persistence,
			revokeToken,
			authorize: async () => false,
		});
		expect(await vetting.restoreSealed()).toBe(1);
		await vetting.vetted();
		await vetting.revocations();
		expect(revoked).toEqual([grant.accessToken, "ghu_last", grant.accessToken]);
	});

	it("restores each login whole or not at all: one it can't open leaves the others restored, checked and told", async () => {
		let { storage, clock } = await fixture();
		let issuer = new Sessions(storage, true, clock, { persistence });
		await storage.users.put({ id: "U_removed", login: "removed", avatarUrl: "", now: clock() });
		await storage.users.put({ id: "U_broken", login: "broken", avatarUrl: "", now: clock() });
		for (let index = 0; index < 3; index++) await issuer.issue("U_removed", grant);
		await issuer.issue("U_broken", grant);
		let get = storage.users.get.bind(storage.users);
		storage.users.get = async id => {
			if (id === "U_broken") throw new Error("storage is unavailable");
			return get(id);
		};
		let checked: string[] = [];
		let logged: unknown[][] = [];
		let info = console.info;
		console.info = (...values: unknown[]) => logged.push(values);
		let restarted = new Sessions(storage, true, clock, {
			persistence,
			authorize: async user => {
				checked.push(user.id);
				return user.id !== "U_removed";
			},
		});
		try {
			// U_test's own login, and U_removed's three: U_broken's can't be opened.
			expect(await restarted.restoreSealed()).toBe(4);
			await restarted.vetted();
		} finally {
			console.info = info;
		}
		expect(JSON.stringify(logged).match(/restored @removed's sign-in/g)).toHaveLength(3);
		expect(checked.filter(id => id === "U_removed")).not.toHaveLength(0);
		expect(restarted.signedIn("U_removed")).toBe(false);
		expect(restarted.signedIn("U_broken")).toBe(false);
		expect(restarted.signedIn("U_test")).toBe(true);
	});

	it("checks a restored login's admission again only after a growing wait where GitHub couldn't answer, never counting it meanwhile", async () => {
		let { storage, clock, advance } = await fixture();
		let asked = 0;
		let answering = false;
		let restarted = new Sessions(storage, true, clock, {
			persistence,
			authorize: async () => {
				asked++;
				if (!answering) throw new GitHubError("GitHub is unavailable", 502);
				return true;
			},
		});
		expect(await restarted.restoreSealed()).toBe(1);
		await restarted.vetted();
		expect(asked).toBe(1);
		// Every pool poll asks: none asks GitHub again before its wait is up.
		for (let index = 0; index < 10; index++) expect(restarted.signedIn("U_test")).toBe(false);
		await Bun.sleep(10);
		expect(asked).toBe(1);
		// Past the longest first wait, the next ask checks again, once.
		answering = true;
		advance(60_000);
		expect(restarted.signedIn("U_test")).toBe(false);
		expect(restarted.signedIn("U_test")).toBe(false);
		await Bun.sleep(10);
		expect(asked).toBe(2);
		expect(restarted.signedIn("U_test")).toBe(true);
	});

	it("records no refusal, deletes nothing and revokes nothing at GitHub from a process that no longer holds the writer lease", async () => {
		let { storage, issued, clock, advance } = await fixture();
		let revoked: string[] = [];
		let writer = true;
		let restarted = new Sessions(storage, true, clock, {
			persistence,
			writer: () => writer,
			refresh: async () => {
				throw new GitHubTokenError("GitHub rejected the token refresh", 401, true);
			},
			revokeToken: async token => {
				revoked.push(token);
			},
		});
		expect(await restarted.restoreSealed()).toBe(1);
		// Its lease is gone, and its refresh is refused: what that means is the next writer's to say.
		writer = false;
		advance(grant.accessExpiresIn * 1_000);
		expect(await restarted.forUser("U_test")).toBeUndefined();
		await restarted.revocations();
		expect(revoked).toEqual([]);
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		// Nor does it write the login again.
		expect((await storage.sessions.get(issued.id, clock()))?.credentials?.revision).toBe(1);
	});

	it("answers a sign-out a process past its writer lease can't make last as unavailable, so the browser keeps its cookie and asks the next writer", async () => {
		let { storage, issued, request, clock } = await fixture();
		let revoked: string[] = [];
		let writer = true;
		let leaving = new Sessions(storage, true, clock, {
			persistence,
			writer: () => writer,
			revokeToken: async token => {
				revoked.push(token);
			},
		});
		expect(await leaving.authenticate(request)).toBeDefined();
		writer = false;
		await expect(leaving.revoke(request)).rejects.toMatchObject({ failure: "unavailable" });
		expect(await storage.sessions.get(issued.id, clock())).toBeDefined();
		// The next writer takes the same sign-out, and it lasts.
		let taking = new Sessions(storage, true, clock, {
			persistence,
			revokeToken: async token => {
				revoked.push(token);
			},
		});
		expect(await taking.revoke(request)).toBe(issued.id);
		await taking.revocations();
		expect(await storage.sessions.get(issued.id, clock())).toBeUndefined();
		expect(revoked).toEqual([grant.accessToken]);
		expect(await new Sessions(storage, true, clock, { persistence }).restoreSealed()).toBe(0);
	});

	it("answers a sign-out unavailable when its process loses the writer lease while it runs, and the next writer's sign-out lasts", async () => {
		let { storage, issued, request, clock } = await fixture();
		let revoked: string[] = [];
		let revokeToken = async (token: string) => {
			revoked.push(token);
		};
		// Held when the sign-out starts, run out by the time it would delete the login.
		let checks = 0;
		let leaving = new Sessions(storage, true, clock, {
			persistence,
			writer: () => ++checks <= 1,
			revokeToken,
		});
		expect(await leaving.authenticate(request)).toBeDefined();
		checks = 0;
		await expect(leaving.revoke(request)).rejects.toMatchObject({ failure: "unavailable" });
		await leaving.revocations();
		expect(revoked).toEqual([]);
		expect(await storage.sessions.get(issued.id, clock())).toBeDefined();
		expect(await new Sessions(storage, true, clock, { persistence }).restoreSealed()).toBe(1);

		// Ending it as a Planner's machine ends is refused the same way.
		let ending = new Sessions(storage, true, clock, {
			persistence,
			writer: () => ++checks <= 1,
			revokeToken,
		});
		expect(await ending.authenticate(request)).toBeDefined();
		checks = 0;
		await expect(ending.end(issued.id)).rejects.toMatchObject({ failure: "unavailable" });
		expect(await storage.sessions.get(issued.id, clock())).toBeDefined();

		// A fresh process whose lease runs out while it reads the login from storage.
		let writer = true;
		let reading = new Sessions(storage, true, clock, { persistence, writer: () => writer });
		let get = storage.sessions.get.bind(storage.sessions);
		storage.sessions.get = async (id, now) => {
			let found = await get(id, now);
			writer = false;
			return found;
		};
		await expect(reading.revoke(request)).rejects.toMatchObject({ failure: "unavailable" });
		storage.sessions.get = get;
		expect(await storage.sessions.get(issued.id, clock())).toBeDefined();

		// The browser asks again and reaches the next writer: that sign-out lasts.
		let taking = new Sessions(storage, true, clock, { persistence, revokeToken });
		expect(await taking.revoke(request)).toBe(issued.id);
		await taking.revocations();
		expect(revoked).toEqual([grant.accessToken]);
		expect(await storage.sessions.get(issued.id, clock())).toBeUndefined();
		expect(await new Sessions(storage, true, clock, { persistence }).restoreSealed()).toBe(0);
	});

	it("answers a sign-out unavailable when, as it reads the login, something else here lets go of it past the writer lease", async () => {
		let { storage, issued, request, clock, advance } = await fixture({
			...grant,
			refreshExpiresIn: 60 * 60,
		});
		let checks = 0;
		let leaving = new Sessions(storage, true, clock, { persistence, writer: () => ++checks <= 1 });
		expect(await leaving.restoreSealed()).toBe(1);
		// Its refresh token has run out, so the next use of the login ends it.
		advance(grant.accessExpiresIn * 1_000);
		checks = 0;
		// A background use of the login runs while the sign-out reads it, after the lease ran out.
		let [signedOut, used] = await Promise.allSettled([
			leaving.revoke(request),
			leaving.resolve(issued.id),
		]);
		expect(signedOut).toMatchObject({ status: "rejected", reason: { failure: "unavailable" } });
		expect(used).toEqual({ status: "fulfilled", value: undefined });
		expect(await storage.sessions.get(issued.id, clock())).toBeDefined();
	});

	it("answers a sign-out unavailable when the writer lease passes before its write commits, and the next writer, which restored the login meanwhile, ends it on the retry", async () => {
		// Whether this process's own clock sees the lease pass, or only storage does.
		for (let noticed of [true, false]) {
			let { storage, issued, request, clock } = await fixture();
			let first = (await storage.leases.acquire("writer", "leaving", 60_000))!;
			let writer = true;
			let taking: Sessions | undefined;
			let leaving = new Sessions(storage, true, clock, {
				persistence,
				writer: () => writer,
				lease: () => first,
			});
			// The sign-out's write waits long enough that the next writer takes the lease and restores
			// what storage keeps.
			let signOut = storage.sessions.signOut.bind(storage.sessions);
			storage.sessions.signOut = async (id, now, lease) => {
				writer = !noticed;
				expect(await storage.leases.release(first)).toBe(true);
				let next = (await storage.leases.acquire("writer", "taking", 60_000))!;
				taking = new Sessions(storage, true, clock, { persistence, lease: () => next });
				expect(await taking.restoreSealed()).toBe(1);
				storage.sessions.signOut = signOut;
				return signOut(id, now, lease);
			};
			await expect(leaving.revoke(request)).rejects.toMatchObject({ failure: "unavailable" });
			expect(await storage.sessions.get(issued.id, clock())).toBeDefined();
			expect(taking!.signedIn("U_test")).toBe(true);
			// The browser keeps its cookie and asks again, which reaches the next writer.
			expect(await taking!.revoke(request)).toBe(issued.id);
			expect(taking!.signedIn("U_test")).toBe(false);
			expect(await taking!.forUser("U_test")).toBeUndefined();
			expect(await storage.sessions.get(issued.id, clock())).toBeUndefined();
		}
	});

	it("signs out a stored login this process can't open: deleted all the same, so no process restores it", async () => {
		let { storage, issued, request, clock } = await fixture();
		// This process serves another origin, which doesn't list the one the login was stored under.
		let elsewhere = new Sessions(storage, true, clock, {
			persistence: { ...persistence, origin: "https://preview.test" },
		});
		expect(await elsewhere.revoke(request)).toBe(issued.id);
		expect(await storage.sessions.get(issued.id, clock())).toBeUndefined();
		expect(await new Sessions(storage, true, clock, { persistence }).restoreSealed()).toBe(0);
		// A cookie with another secret signs nothing out.
		let other = await fixture();
		let foreign = new Request(other.request.url, {
			headers: {
				cookie: other.request.headers.get("cookie")!.replace(/\.[^.]+$/, `.${"A".repeat(43)}`),
			},
		});
		expect(await new Sessions(other.storage, true, other.clock, { persistence }).revoke(foreign))
			.toBeUndefined();
		expect(await other.storage.sessions.get(other.issued.id, other.clock())).toBeDefined();
	});

	it("finishes a delete begun while a sign-out read the login before it answers", async () => {
		let { storage, issued, request, clock } = await fixture();
		let sessions = new Sessions(storage, true, clock, { persistence });
		let reading = Promise.withResolvers<void>();
		let read = Promise.withResolvers<void>();
		let get = storage.sessions.get.bind(storage.sessions);
		storage.sessions.get = async (id, now) => {
			reading.resolve();
			await read.promise;
			return get(id, now);
		};
		let signingOut = sessions.revoke(request);
		await reading.promise;
		storage.sessions.get = get;
		// Meanwhile the login ends here another way, and its delete fails.
		expect(await sessions.restoreSealed()).toBe(1);
		let remove = storage.sessions.delete.bind(storage.sessions);
		storage.sessions.delete = async () => {
			throw new Error("database unavailable");
		};
		await expect(sessions.end(issued.id)).rejects.toThrow("database unavailable");
		storage.sessions.delete = remove;
		read.resolve();
		// The sign-out deletes it again rather than answering while storage keeps it.
		expect(await signingOut).toBe(issued.id);
		expect(await storage.sessions.get(issued.id, clock())).toBeUndefined();
	});

	it("answers a sign-out only once a delete another use of the login began has lasted", async () => {
		let { storage, issued, request, clock, advance } = await fixture({
			...grant,
			refreshExpiresIn: 60 * 60,
		});
		let sessions = new Sessions(storage, true, clock, { persistence, writer: () => true });
		expect(await sessions.restoreSealed()).toBe(1);
		advance(grant.accessExpiresIn * 1_000);
		let remove = storage.sessions.delete.bind(storage.sessions);
		storage.sessions.delete = async () => {
			throw new Error("database unavailable");
		};
		// A background use ends the login while the sign-out reads it, and that delete fails.
		let [signedOut, used] = await Promise.allSettled([
			sessions.revoke(request),
			sessions.resolve(issued.id),
		]);
		expect(signedOut).toMatchObject({
			status: "rejected",
			reason: { message: "database unavailable" },
		});
		expect(used).toMatchObject({ status: "rejected", reason: { message: "database unavailable" } });
		expect(await storage.sessions.get(issued.id, clock())).toBeDefined();
		storage.sessions.delete = remove;
		expect(await sessions.revoke(request)).toBe(issued.id);
		expect(await storage.sessions.get(issued.id, clock())).toBeUndefined();
	});

	it("leaves the sign-outs it couldn't make to the next writer as it cleans up past the writer lease", async () => {
		let { storage, issued, request, clock } = await fixture();
		let writer = true;
		let leaving = new Sessions(storage, true, clock, { persistence, writer: () => writer });
		let signOut = storage.sessions.signOut.bind(storage.sessions);
		storage.sessions.signOut = async () => {
			throw new Error("database unavailable");
		};
		await expect(leaving.revoke(request)).rejects.toThrow("database unavailable");
		storage.sessions.signOut = signOut;
		writer = false;
		expect(await leaving.cleanupExpired()).toBe(0);
		expect(await storage.sessions.get(issued.id, clock())).toBeDefined();
		// The browser's retry at the next writer deletes it.
		let taking = new Sessions(storage, true, clock, { persistence });
		expect(await taking.revoke(request)).toBe(issued.id);
		expect(await storage.sessions.get(issued.id, clock())).toBeUndefined();
	});

	it("stops cleaning up, without an error, once the writer lease passes partway through", async () => {
		let { storage, sessions, request, clock } = await fixture();
		let other = await sessions.issue("U_test", grant);
		let otherRequest = new Request(request.url, {
			headers: { cookie: other.cookie.split(";", 1)[0]! },
		});
		let writer = true;
		let leaving = new Sessions(storage, true, clock, { persistence, writer: () => writer });
		let signOut = storage.sessions.signOut.bind(storage.sessions);
		storage.sessions.signOut = async () => {
			throw new Error("database unavailable");
		};
		for (let signingOut of [request, otherRequest]) {
			await expect(leaving.revoke(signingOut)).rejects.toThrow("database unavailable");
		}
		// The lease passes while the first of them is made.
		storage.sessions.signOut = async (id, now, lease) => {
			writer = false;
			return signOut(id, now, lease);
		};
		expect(await leaving.cleanupExpired()).toBe(0);
		expect(await storage.sessions.sealed(clock())).toHaveLength(1);
	});

	it("deletes nothing expired, without an error, once the writer lease passes as the clean-up ends an expired login", async () => {
		let { storage, sessions, issued, clock, advance } = await fixture();
		let writer = true;
		let restored = new Sessions(storage, true, clock, {
			persistence,
			writer: () => writer,
			// The lease passes while the clean-up records the end of the login it holds.
			onRevoked: async () => {
				writer = false;
			},
		});
		expect(await restored.restoreSealed()).toBe(1);
		// Another login, which only storage keeps, expires with it.
		let other = await sessions.issue("U_test", grant);
		advance(issued.expiresAt.getTime() - clock().getTime());
		expect(await restored.cleanupExpired()).toBe(0);
		let before = new Date(issued.expiresAt.getTime() - 1);
		expect(await storage.sessions.get(issued.id, before)).toBeDefined();
		expect(await storage.sessions.get(other.id, before)).toBeDefined();
	});

	it("restores no login signed out of, expired, or refused by GitHub", async () => {
		let signedOut = await fixture();
		await signedOut.sessions.revoke(signedOut.request);
		// Signing out deletes what storage kept of it.
		expect(await signedOut.storage.sessions.get(signedOut.issued.id, signedOut.clock()))
			.toBeUndefined();
		let afterSignOut = new Sessions(signedOut.storage, true, signedOut.clock, { persistence });
		expect(await afterSignOut.restoreSealed()).toBe(0);
		expect(await afterSignOut.forUser("U_test")).toBeUndefined();

		let expired = await fixture();
		expired.advance(expired.issued.expiresAt.getTime() - expired.clock().getTime());
		let afterExpiry = new Sessions(expired.storage, true, expired.clock, { persistence });
		expect(await afterExpiry.restoreSealed()).toBe(0);
		expect(afterExpiry.signedIn("U_test")).toBe(false);

		// GitHub refuses its refresh: the login ends, and what storage kept of it goes.
		let refused = await fixture();
		let restored = new Sessions(refused.storage, true, refused.clock, {
			persistence,
			refresh: () => Promise.reject(new GitHubTokenError("revoked", 401, true)),
		});
		expect(await restored.restoreSealed()).toBe(1);
		refused.advance(grant.accessExpiresIn * 1_000);
		expect(await restored.forUser("U_test")).toBeUndefined();
		expect(await refused.storage.sessions.get(refused.issued.id, refused.clock())).toBeUndefined();
		let later = new Sessions(refused.storage, true, refused.clock, { persistence });
		expect(await later.restoreSealed()).toBe(0);
	});

	it("rejects another key, deployment or GitHub App", async () => {
		let { storage, request, clock } = await fixture();
		for (
			let changed of [
				{ ...persistence, key: new Uint8Array(32).fill(8) },
				{ ...persistence, origin: "https://preview.test" },
				{ ...persistence, clientId: "another-app" },
			]
		) {
			let restarted = new Sessions(storage, true, clock, { persistence: changed });
			expect(await restarted.authenticate(request)).toBeUndefined();
		}
	});

	it("restores a session saved before the deployment moved and re-encrypts it under the new origin", async () => {
		let { storage, issued, request, clock } = await fixture();
		let moved = {
			...persistence,
			origin: "https://chopin.example.com",
			previousOrigins: ["https://chopin.test"],
		};
		let logged: unknown[][] = [];
		let info = console.info;
		console.info = (...values: unknown[]) => logged.push(values);
		let restored;
		try {
			// Two processes restore the same browser at once; one move wins, both sign in.
			restored = await Promise.all([
				new Sessions(storage, true, clock, { persistence: moved }).authenticate(request),
				new Sessions(storage, true, clock, { persistence: moved }).authenticate(request),
			]);
		} finally {
			console.info = info;
		}
		for (let result of restored) expect(result?.access.token).toBe(grant.accessToken);
		expect((await storage.sessions.get(issued.id, clock()))!.credentials!.revision).toBe(2);
		expect(logged.length).toBeGreaterThan(0);
		expect(JSON.stringify(logged)).not.toContain(grant.accessToken);

		let { previousOrigins: _, ...settled } = moved;
		let later = new Sessions(storage, true, clock, { persistence: settled });
		expect((await later.authenticate(request))?.access.token).toBe(grant.accessToken);
		let unlisted = new Sessions(storage, true, clock, {
			persistence: { ...persistence, origin: "https://other.example.com" },
		});
		expect(await unlisted.authenticate(request)).toBeUndefined();
	});

	it("holds no browser login a refusal recorded while it moved to the new origin covers, though a newer sign-in lifted that refusal", async () => {
		let { storage, sessions, issued, request, clock, advance } = await fixture();
		let moved = {
			...persistence,
			origin: "https://chopin.example.com",
			previousOrigins: ["https://chopin.test"],
		};
		advance(1_000);
		// As the login is stored again under the new origin, GitHub's refusal of mona is recorded, and
		// her newer sign-in lifts it.
		let reseal = storage.sessions.reseal.bind(storage.sessions);
		storage.sessions.reseal = async (...args) => {
			let resealed = await reseal(...args);
			expect(await storage.githubRefusals.refuse("U_test", clock(), clock())).toBe(true);
			advance(1_000);
			await sessions.issue("U_test", { ...grant, accessToken: "ghu_newer" });
			return resealed;
		};
		expect(await new Sessions(storage, true, clock, { persistence: moved }).authenticate(request))
			.toBeUndefined();
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		expect(await storage.sessions.get(issued.id, clock())).toBeDefined();
	});

	it("refuses a session saved under an origin that is not listed as previous", async () => {
		let { storage, issued, request, clock } = await fixture();
		let restarted = new Sessions(storage, true, clock, {
			persistence: {
				...persistence,
				origin: "https://chopin.example.com",
				previousOrigins: ["https://old.example.com"],
			},
		});
		expect(await restarted.authenticate(request)).toBeUndefined();
		expect((await storage.sessions.get(issued.id, clock()))!.credentials!.revision).toBe(1);
	});

	it("authenticates the ciphertext, identity, lifetime, verifier and revision together", async () => {
		let { storage, issued, request, clock } = await fixture();
		let saved = (await storage.sessions.get(issued.id, clock()))!;
		let mutations: ((row: StoredWebSession) => void)[] = [
			row => {
				row.credentials!.ciphertext[20]! ^= 1;
			},
			row => {
				row.userId = "another-user";
			},
			row => {
				row.id = crypto.randomUUID();
			},
			row => {
				row.createdAt = new Date(row.createdAt.getTime() - 1);
			},
			row => {
				row.expiresAt = new Date(row.expiresAt.getTime() + 1);
			},
			row => {
				row.credentials!.secretHash[0]! ^= 1;
			},
			row => {
				row.credentials!.revision++;
			},
		];
		for (let mutate of mutations) {
			let altered = structuredClone(saved);
			mutate(altered);
			storage.sessions.get = async () => altered;
			let restarted = new Sessions(storage, true, clock, { persistence });
			expect(await restarted.authenticate(request)).toBeUndefined();
		}
	});

	it("shares concurrent restoration and refresh, persisting the rotated token before returning", async () => {
		let { storage, request, clock, advance, issued } = await fixture();
		advance(8 * 60 * 60 * 1_000);
		let refreshes = 0;
		let restarted = new Sessions(storage, true, clock, {
			persistence,
			refresh: async token => {
				expect(token).toBe(grant.refreshToken);
				refreshes++;
				return { ...grant, accessToken: "ghu_rotated", refreshToken: "ghr_rotated" };
			},
		});
		let restored = await Promise.all(
			Array.from({ length: 8 }, () => restarted.authenticate(request)),
		);
		expect(refreshes).toBe(1);
		for (let result of restored) {
			expect(result?.access).toMatchObject({ token: "ghu_rotated", revision: 2 });
		}
		let again = new Sessions(storage, true, clock, { persistence });
		expect((await again.authenticate(request))?.access.token).toBe("ghu_rotated");
		expect((await again.authenticate(request))?.session.expiresAt).toEqual(issued.expiresAt);
		advance(30 * 24 * 60 * 60 * 1_000);
		expect(await new Sessions(storage, true, clock, { persistence }).authenticate(request))
			.toBeUndefined();
	});

	it("can durably log out immediately after restart without refreshing or authorizing", async () => {
		let { storage, issued, request, clock, advance } = await fixture();
		advance(8 * 60 * 60 * 1_000);
		let restarted = new Sessions(storage, true, clock, {
			persistence,
			refresh: async () => {
				throw new Error("must not contact GitHub");
			},
			authorize: async () => {
				throw new Error("must not contact GitHub");
			},
		});
		expect(await restarted.revoke(request)).toBe(issued.id);
		expect(await new Sessions(storage, true, clock, { persistence }).authenticate(request))
			.toBeUndefined();
	});

	it("does not revive a logout while a rotated credential write is in flight", async () => {
		let { storage, issued, request, clock, advance } = await fixture();
		advance(8 * 60 * 60 * 1_000);
		let started = Promise.withResolvers<void>();
		let release = Promise.withResolvers<void>();
		let rotate = storage.sessions.rotate;
		storage.sessions.rotate = async (...args) => {
			started.resolve();
			await release.promise;
			return rotate(...args);
		};
		let restarted = new Sessions(storage, true, clock, { persistence, refresh: async () => grant });
		let authenticating = restarted.authenticate(request);
		await started.promise;
		await restarted.revoke(request);
		release.resolve();
		expect(await authenticating).toBeUndefined();
		expect(await storage.sessions.get(issued.id, clock())).toBeUndefined();
		expect(await new Sessions(storage, true, clock, { persistence }).authenticate(request))
			.toBeUndefined();
	});

	it("blocks restoration after a failed logout write until durable deletion succeeds", async () => {
		let { storage, sessions, request, clock } = await fixture();
		let signOut = storage.sessions.signOut;
		storage.sessions.signOut = async () => {
			throw new Error("database unavailable");
		};
		await expect(sessions.revoke(request)).rejects.toThrow("database unavailable");
		expect(await sessions.authenticate(request)).toBeUndefined();
		storage.sessions.signOut = signOut;
		await sessions.revoke(request);
		expect(await new Sessions(storage, true, clock, { persistence }).authenticate(request))
			.toBeUndefined();
	});

	it("retains sessions on temporary authorization failures and durably removes revoked access", async () => {
		let { storage, issued, request, clock } = await fixture();
		let restarted = new Sessions(storage, true, clock, {
			persistence,
			authorize: async () => {
				throw new GitHubError("temporary failure", 503);
			},
		});
		await expect(restarted.authenticate(request)).rejects.toMatchObject({ status: 503 });
		expect(await storage.sessions.get(issued.id, clock())).toBeDefined();
		restarted = new Sessions(storage, true, clock, { persistence, authorize: async () => false });
		expect(await restarted.authenticate(request)).toBeUndefined();
		expect(await storage.sessions.get(issued.id, clock())).toBeUndefined();
	});

	it("removes a rejected refresh token and a rotated token that could not be saved", async () => {
		for (let failure of ["refresh", "storage"]) {
			let { storage, issued, request, clock, advance } = await fixture();
			advance(8 * 60 * 60 * 1_000);
			let rotate = storage.sessions.rotate.bind(storage.sessions);
			storage.sessions.rotate = async () => {
				throw new Error("database unavailable");
			};
			let restarted = new Sessions(storage, true, clock, {
				persistence,
				refresh: async () => {
					if (failure === "refresh") throw new GitHubTokenError("rejected", 401, true);
					return grant;
				},
			});
			if (failure === "refresh") {
				// A refused login ends only once storage keeps that nothing later can be stored for it.
				await expect(restarted.authenticate(request)).rejects.toThrow("database unavailable");
				expect(await storage.sessions.get(issued.id, clock())).toBeDefined();
				storage.sessions.rotate = rotate;
			}
			expect(await restarted.authenticate(request)).toBeUndefined();
			expect(await storage.sessions.get(issued.id, clock())).toBeUndefined();
		}
	});
});

/** A Key Vault key that wraps a data key by keeping it, answering only while `up`. */
function heldKeys() {
	let state = { up: true, wraps: true, kept: new Map<string, Uint8Array>() };
	let key = {
		id: keyVaultKeyId(
			"https://chopin.vault.azure.net/keys/credentials",
			"CREDENTIAL_KEY_VAULT_KEY",
		),
		wrap: async (_algorithm: "RSA-OAEP-256", dataKey: Uint8Array) => {
			if (!state.up || !state.wraps) throw new Error("Key Vault refused");
			let handle = crypto.getRandomValues(new Uint8Array(256));
			state.kept.set(Buffer.from(handle).toString("hex"), dataKey.slice());
			return {
				keyId: "https://chopin.vault.azure.net/keys/credentials/0123456789abcdef0123456789abcdef",
				value: handle,
			};
		},
		unwrap: async (_algorithm: "RSA-OAEP-256", wrapped: Uint8Array, keyId: string) => {
			if (!state.up) throw new Error("Key Vault refused");
			return { keyId, value: state.kept.get(Buffer.from(wrapped).toString("hex"))!.slice() };
		},
	};
	return { key, state };
}

describe("a login sealed under Key Vault", () => {
	it("opens in any process while Key Vault answers, and is neither signed out nor forgotten while it doesn't", async () => {
		let { key, state } = heldKeys();
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let process = (vault?: CredentialVault) =>
			new Sessions(storage, true, clock, {
				persistence: { ...persistence, ...(vault ? { vault } : {}) },
			});
		let issued = await process({ key, seal: "key-vault" }).issue("U_test", grant);
		let cookie = issued.cookie.split(";", 1)[0]!;
		let request = new Request(`${persistence.origin}/api/session`, { headers: { cookie } });
		let row = await storage.sessions.get(issued.id, now);
		expect(row?.credentials?.ciphertext[0]).toBe(2);
		expect(Buffer.from(row!.credentials!.ciphertext).includes("ghu_persisted_secret")).toBe(false);

		expect((await process({ key, seal: "local" }).authenticate(request))?.user.id).toBe("U_test");

		state.up = false;
		let down = await process({ key, seal: "key-vault" }).authenticate(request).catch(err => err);
		expect(down).toBeInstanceOf(StorageError);
		expect((down as StorageError).failure).toBe("unavailable");
		let unset = await process().authenticate(request).catch(err => err);
		expect(unset).toBeInstanceOf(CredentialKeyUnavailable);
		expect((unset as Error).message).toContain("CREDENTIAL_KEY_VAULT_KEY isn't set");
		expect(await storage.sessions.get(issued.id, now)).toEqual(row);

		state.up = true;
		expect((await process({ key, seal: "key-vault" }).authenticate(request))?.user.id).toBe(
			"U_test",
		);
	});

	it("is found for its person while a retry opens it, though the retry lands as they are looked for", async () => {
		let { key, state } = heldKeys();
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let process = () =>
			new Sessions(storage, true, clock, {
				persistence: { ...persistence, vault: { key, seal: "key-vault" } },
			});
		let issued = await process().issue("U_test", grant);
		// The next writer starts while Key Vault is down: the login waits to be opened again.
		state.up = false;
		let next = process();
		expect(await next.restoreSealed()).toBe(0);
		expect(await next.forUser("U_test").catch(err => err)).toBeInstanceOf(CredentialKeyUnavailable);
		// Key Vault answers. The person is looked for just as the retry's last read comes back.
		state.up = true;
		let among = storage.githubRefusals.lastRefusedAmong.bind(storage.githubRefusals);
		let looking: Promise<AuthenticatedSession | undefined> | undefined;
		storage.githubRefusals.lastRefusedAmong = people => {
			let read = among(people);
			void read.then(() => looking ??= next.forUser("U_test"));
			return read;
		};
		expect(await next.restoreSealed(new Set([issued.id]))).toBe(1);
		expect((await looking)?.session.id).toBe(issued.id);
	});

	describe("signed out of while a turn rests on it, as the next writer starts with Key Vault down", () => {
		async function world() {
			let { key, state } = heldKeys();
			let storage = new MemoryStorage();
			let now = new Date("2026-08-13T12:00:00.000Z");
			let clock = () => now;
			await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
			let revoked: string[] = [];
			let running = new Set<string>();
			let process = (seal: "local" | "key-vault" = "key-vault") =>
				new Sessions(storage, true, clock, {
					persistence: { ...persistence, vault: { key, seal } },
					revokeToken: async token => {
						revoked.push(token);
					},
					workRunning: rest => running.has(rest.work),
				});
			/** A login signed out of while its turn on `document` rests on it, sealed as `seal` says. */
			let held = async (document: string, seal: "local" | "key-vault", token: string) => {
				let first = process(seal);
				let issued = await first.issue("U_test", { ...grant, accessToken: token });
				let cookie = issued.cookie.split(";", 1)[0]!;
				let request = new Request(`${persistence.origin}/api/session`, { headers: { cookie } });
				let work = plannerWork(document);
				running.add(work);
				expect(await first.rest(issued.id, work, { session: `S_${document}`, turn: "T_1" })).toBe(
					true,
				);
				expect(await first.revoke(request)).toBe(issued.id);
				return { id: issued.id, end: () => running.delete(work) };
			};
			// The tries each writer's sweep makes at the logins Key Vault couldn't open as it started.
			let reopens = new WeakMap<Sessions, Promise<number>[]>();
			/**
			 * The writer's rest sweeps, a while apart, as it runs them: each, unless `settle` is false,
			 * once the try it made at the logins Key Vault couldn't open (`restoreSealed`) has settled,
			 * however long Key Vault took. A sweep doesn't wait on that try itself.
			 */
			let sweeps = async (next: Sessions, count: number, settle = true) => {
				let started = reopens.get(next);
				if (!started) {
					let tries: Promise<number>[] = started = [];
					reopens.set(next, tries);
					let restore = next.restoreSealed.bind(next);
					next.restoreSealed = only => {
						let reopening = restore(only);
						tries.push(reopening);
						return reopening;
					};
				}
				for (let step = 0; step < count; step++) {
					await next.sweep();
					if (settle) await Promise.allSettled(started.splice(0));
					await Bun.sleep(1);
					now = new Date(now.getTime() + REST_QUIET_MS / 2);
				}
				await next.revocations();
			};
			let stored = async (id: string) => !!await storage.sessions.get(id, clock());
			return { key, state, storage, revoked, process, held, sweeps, stored };
		}

		it("ends once Key Vault answers and its turn is over", async () => {
			let { state, revoked, process, held, sweeps, stored } = await world();
			let login = await held("D_planning", "key-vault", "ghu_vault");
			state.up = false;
			let next = process();
			expect(await next.restoreSealed()).toBe(0);
			state.up = true;
			login.end();
			await sweeps(next, 6);
			expect(await stored(login.id)).toBe(false);
			expect(revoked).toEqual(["ghu_vault"]);
		});

		it("is still tried again after a failed read of GitHub's refusals as it opened", async () => {
			let { state, storage, revoked, process, held, sweeps, stored } = await world();
			let login = await held("D_planning", "key-vault", "ghu_vault");
			state.up = false;
			let next = process();
			expect(await next.restoreSealed()).toBe(0);
			state.up = true;
			let among = storage.githubRefusals.lastRefusedAmong.bind(storage.githubRefusals);
			let failures = 1;
			storage.githubRefusals.lastRefusedAmong = async people => {
				if (failures-- > 0) throw new Error("PostgreSQL didn't answer");
				return among(people);
			};
			login.end();
			let warn = spyOn(console, "warn").mockImplementation(() => {});
			await sweeps(next, 8);
			warn.mockRestore();
			expect(await stored(login.id)).toBe(false);
			expect(revoked).toEqual(["ghu_vault"]);
		});

		it("is still tried again after a failed read of when GitHub last refused its person", async () => {
			let { state, storage, revoked, process, held, sweeps, stored } = await world();
			let login = await held("D_planning", "key-vault", "ghu_vault");
			state.up = false;
			let next = process();
			expect(await next.restoreSealed()).toBe(0);
			state.up = true;
			let last = storage.githubRefusals.lastRefusedAt.bind(storage.githubRefusals);
			let failures = 1;
			storage.githubRefusals.lastRefusedAt = async userId => {
				if (failures-- > 0) throw new Error("PostgreSQL didn't answer");
				return last(userId);
			};
			login.end();
			let warn = spyOn(console, "warn").mockImplementation(() => {});
			await sweeps(next, 8);
			warn.mockRestore();
			expect(await stored(login.id)).toBe(false);
			expect(revoked).toEqual(["ghu_vault"]);
		});

		it("doesn't hold up ending the logins this writer opened while Key Vault doesn't answer", async () => {
			let { key, state, revoked, process, held, sweeps, stored } = await world();
			let vaulted = await held("D_planning", "key-vault", "ghu_vault");
			let local = await held("D_other", "local", "ghu_local");
			state.up = false;
			let next = process();
			expect(await next.restoreSealed()).toBe(1);
			// Key Vault takes each try at the login it couldn't open, and doesn't answer.
			state.up = true;
			let unwrap = key.unwrap;
			let answer = Promise.withResolvers<void>();
			key.unwrap = async (algorithm, wrapped, keyId) => {
				await answer.promise;
				return unwrap(algorithm, wrapped, keyId);
			};
			vaulted.end();
			local.end();
			await sweeps(next, 6, false);
			expect([await stored(local.id), await stored(vaulted.id)]).toEqual([false, true]);
			expect(revoked).toEqual(["ghu_local"]);
			// Once Key Vault answers, the other ends too.
			answer.resolve();
			await sweeps(next, 6);
			expect(await stored(vaulted.id)).toBe(false);
			expect(revoked).toEqual(["ghu_local", "ghu_vault"]);
		});
	});

	it("keeps the token GitHub rotated when Key Vault fails around the refresh, and ends nothing", async () => {
		let { key, state } = heldKeys();
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let github = new GitHubTokens();
		let downWhileAsked = false;
		let refresh = async (refreshToken: string) => {
			if (downWhileAsked) state.up = false;
			return github.refresh(refreshToken);
		};
		let process = () =>
			new Sessions(storage, true, clock, {
				persistence: { ...persistence, vault: { key, seal: "key-vault" } },
				refresh,
			});
		let sessions = process();
		let issued = await sessions.issue("U_test", github.grant("phone"));
		now = new Date(now.getTime() + 8 * 60 * 60_000 - 4 * 60_000);
		let row = await storage.sessions.get(issued.id, now);

		// Key Vault can't wrap: GitHub is asked nothing, and the login goes on with its token.
		state.wraps = false;
		expect((await sessions.resolve(issued.id))?.access.token).toBe("ghu_phone");
		expect(await storage.sessions.get(issued.id, now)).toEqual(row);
		expect(await github.checkToken("ghu_phone")).toBe(true);

		// Key Vault fails while GitHub rotates: the new token is sealed and stored anyway.
		state.wraps = true;
		downWhileAsked = true;
		expect((await sessions.resolve(issued.id))?.access.token).toBe("ghu_rotated_1");
		let rotated = await storage.sessions.get(issued.id, now);
		expect(rotated?.credentials?.revision).toBe(row!.credentials!.revision + 1);
		state.up = true;
		downWhileAsked = false;
		let restarted = process();
		expect(await restarted.restoreSealed()).toBe(1);
		expect((await restarted.resolve(issued.id))?.access.token).toBe("ghu_rotated_1");
	});

	it("tries again a login Key Vault couldn't open when the process started, and never says there is none meanwhile", async () => {
		let { key, state } = heldKeys();
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let vault: CredentialVault = { key, seal: "key-vault" };
		let process = () =>
			new Sessions(storage, true, clock, { persistence: { ...persistence, vault } });
		await process().issue("U_test", grant);
		state.up = false;
		let restarted = process();
		expect(await restarted.restoreSealed()).toBe(0);
		expect(await restarted.forUser("U_test").catch(err => err)).toBeInstanceOf(
			CredentialKeyUnavailable,
		);
		state.up = true;
		// Tried again at most every half minute.
		expect(await restarted.forUser("U_test").catch(err => err)).toBeInstanceOf(
			CredentialKeyUnavailable,
		);
		now = new Date(now.getTime() + 30_000);
		expect((await restarted.forUser("U_test"))?.user.id).toBe("U_test");
	});

	it("asks GitHub nothing for a login that ended while Key Vault was wrapping its next key", async () => {
		let { key: keys } = heldKeys();
		let wrapping = Promise.withResolvers<void>();
		let started = Promise.withResolvers<void>();
		let slow = { now: false };
		let key: CredentialVault["key"] = {
			id: keyVaultKeyId(
				"https://chopin.vault.azure.net/keys/credentials",
				"CREDENTIAL_KEY_VAULT_KEY",
			),
			wrap: async (algorithm, dataKey) => {
				if (slow.now) {
					started.resolve();
					await wrapping.promise;
				}
				return keys.wrap(algorithm, dataKey);
			},
			unwrap: keys.unwrap,
		};
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let github = new GitHubTokens();
		let asked = 0;
		let sessions = new Sessions(storage, true, clock, {
			persistence: { ...persistence, vault: { key, seal: "key-vault" } },
			refresh: async refreshToken => {
				asked++;
				return github.refresh(refreshToken);
			},
		});
		let issued = await sessions.issue("U_test", github.grant("phone"));
		now = new Date(now.getTime() + 8 * 60 * 60_000 - 4 * 60_000);
		slow.now = true;
		let resolving = sessions.resolve(issued.id);
		await started.promise;
		// Signed out while Key Vault was still wrapping.
		await sessions.end(issued.id);
		wrapping.resolve();
		await resolving.catch(() => undefined);
		expect(asked).toBe(0);
		expect(await github.checkToken("ghu_phone")).toBe(true);
	});

	it("asks GitHub nothing for a login whose process stopped renewing while Key Vault was wrapping", async () => {
		let { key: keys } = heldKeys();
		let wrapping = Promise.withResolvers<void>();
		let started = Promise.withResolvers<void>();
		let slow = { now: false };
		let key: CredentialVault["key"] = {
			id: keyVaultKeyId(
				"https://chopin.vault.azure.net/keys/credentials",
				"CREDENTIAL_KEY_VAULT_KEY",
			),
			wrap: async (algorithm, dataKey) => {
				if (slow.now) {
					started.resolve();
					await wrapping.promise;
				}
				return keys.wrap(algorithm, dataKey);
			},
			unwrap: keys.unwrap,
		};
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let github = new GitHubTokens();
		let asked = 0;
		let sessions = new Sessions(storage, true, clock, {
			persistence: { ...persistence, vault: { key, seal: "key-vault" } },
			refresh: async refreshToken => {
				asked++;
				return github.refresh(refreshToken);
			},
		});
		let issued = await sessions.issue("U_test", github.grant("phone"));
		now = new Date(now.getTime() + 8 * 60 * 60_000 - 4 * 60_000);
		slow.now = true;
		let resolving = sessions.resolve(issued.id);
		await started.promise;
		// The next writer took over while Key Vault was still wrapping.
		sessions.stopRefreshing();
		wrapping.resolve();
		expect((await resolving)?.access.token).toBe("ghu_phone");
		expect(asked).toBe(0);
		expect(await github.checkToken("ghu_phone")).toBe(true);
	});

	it("serves no request from a departing writer's memory once the next writer ended the login", async () => {
		let { storage, issued, request, clock } = await fixture();
		let lease = {
			name: "chopin:writer",
			holder: "leaving",
			token: "t1",
			expiresAt: new Date(clock().getTime() + 60_000),
		};
		let leaseOf = new WriterLease(
			{ renew: async () => undefined } as unknown as LeaseStore,
			{ ttlMs: 60_000, renewMs: 60_000, safetyMs: 1_000, retryMs: 60_000 },
			() => {},
		);
		leaseOf.hold(lease as never);
		let leaving = new Sessions(storage, true, clock, {
			persistence,
			writer: () => leaseOf.holds(),
		});
		expect((await leaving.authenticate(request))?.user.id).toBe("U_test");
		// The process stops; the next writer signs the login out and deletes it.
		await leaving.stopRefreshing();
		await leaseOf.stop();
		let taking = new Sessions(storage, true, clock, { persistence });
		expect(await taking.restoreSealed()).toBe(1);
		await taking.end(issued.id);
		expect(await storage.sessions.get(issued.id, clock())).toBeUndefined();
		// The leaving process still has it in memory, and serves it to nobody: not what hands its
		// token over without yielding, nor what reads it by its ID, nor a browser, nor a grant.
		expect(leaving.token(issued.id, 1)).toBeUndefined();
		expect(await leaving.inspect(issued.id)).toBeUndefined();
		expect(await leaving.resolve(issued.id)).toBeUndefined();
		expect(await leaving.authenticate(request)).toBeUndefined();
		expect(await leaving.forUser("U_test")).toBeUndefined();
	});
});

describe("what a refusal GitHub can't confirm leaves, and when GitHub is asked again", () => {
	const HOUR = 60 * 60 * 1_000;

	/** What `work` says on `console.info` and `console.warn`, in order. */
	async function logged(work: () => Promise<unknown>): Promise<string[]> {
		let lines: string[] = [];
		let info = spyOn(console, "info").mockImplementation((...parts) =>
			void lines.push(parts.join(" "))
		);
		let warn = spyOn(console, "warn").mockImplementation((...parts) =>
			void lines.push(parts.join(" "))
		);
		try {
			await work();
		} finally {
			info.mockRestore();
			warn.mockRestore();
		}
		return lines;
	}

	it("says why a refused login ends alone, naming it by its first eight characters, and ends a refusal pending from before GitHub still took another", async () => {
		let { storage, clock, advance, github, laptop, writer } = await laptopAndPhone();
		await github.refresh("ghr_laptop");
		let taking = writer();
		expect(await taking.restoreSealed()).toBe(2);
		await storage.githubRefusals.pend("U_test", clock(), "github-unanswered");
		advance(63 * 60_000);
		let lines = await logged(() => taking.resolve(laptop.id));
		expect(lines).toContain(
			`[sessions] GitHub refused the refresh token of @mona's sign-in ${
				laptop.id.slice(0, 8)
			}…, which ends alone: GitHub still takes another sign-in of theirs`,
		);
		// GitHub took the phone's token after the refusal began pending: it ends.
		expect(await storage.githubRefusals.pending("U_test")).toBeUndefined();
	});

	it("says what failed when GitHub's answer was unsure, and keeps only the kind of trouble as the pending refusal's cause", async () => {
		let { storage, advance, github, laptop, writer } = await laptopAndPhone({
			checkToken: async () => {
				throw new GitHubError("GitHub's token check is unavailable");
			},
		});
		await github.refresh("ghr_laptop");
		let taking = writer();
		expect(await taking.restoreSealed()).toBe(2);
		advance(63 * 60_000);
		let lines = await logged(() => taking.resolve(laptop.id));
		expect(lines).toContain(
			`[sessions] GitHub refused the refresh token of @mona's sign-in ${
				laptop.id.slice(0, 8)
			}…, which ends alone: GitHub didn't say in time whether their authorization stands (GitHubError: GitHub's token check is unavailable)`,
		);
		expect((await storage.githubRefusals.pending("U_test"))?.cause).toBe("github-unanswered");
	});

	it("says nothing of a login ending alone where GitHub refused the person", async () => {
		let { storage, advance, github, laptop, writer } = await laptopAndPhone();
		let taking = writer();
		expect(await taking.restoreSealed()).toBe(2);
		github.revokeAuthorization();
		advance(63 * 60_000);
		let lines = await logged(() => taking.resolve(laptop.id));
		expect(lines.filter(line => line.includes("which ends alone"))).toEqual([]);
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeDefined();
	});

	it("records as the pending refusal's cause that GitHub can't be asked, or that another sign-in was being refreshed", async () => {
		for (let cause of ["check-unavailable", "refreshing"] as const) {
			let { storage, clock, advance, github, laptop } = await laptopAndPhone();
			await github.refresh("ghr_laptop");
			let taking = new Sessions(storage, true, clock, {
				persistence,
				refresh: github.refresh,
				...(cause === "check-unavailable" ? {} : { checkToken: github.checkToken }),
			});
			expect(await taking.restoreSealed()).toBe(2);
			// The phone's access token near its end too, where that is the trouble: it isn't asked about.
			advance(cause === "check-unavailable" ? 63 * 60_000 : 8 * 60 * 60 * 1_000 - 60_000);
			expect(await taking.resolve(laptop.id)).toBeUndefined();
			expect((await storage.githubRefusals.pending("U_test"))?.cause, cause).toBe(cause);
			expect(github.checked).toEqual([]);
		}
	});

	it("records that storage couldn't say as the pending refusal's cause, saying in the log what storage said", async () => {
		let { storage, advance, github, laptop, phone, writer } = await laptopAndPhone();
		await github.refresh("ghr_laptop");
		let taking = writer();
		expect(await taking.restoreSealed()).toBe(2);
		advance(63 * 60_000);
		let get = storage.sessions.get.bind(storage.sessions);
		storage.sessions.get = async (id, now) => {
			if (id === phone.id) throw new StorageError("unavailable", "the phone's row didn't answer");
			return get(id, now);
		};
		let lines = await logged(() => taking.resolve(laptop.id));
		storage.sessions.get = get;
		expect(lines).toContain(
			`[sessions] GitHub refused the refresh token of @mona's sign-in ${
				laptop.id.slice(0, 8)
			}…, which ends alone: storage didn't say in time (StorageError: the phone's row didn't answer)`,
		);
		expect((await storage.githubRefusals.pending("U_test"))?.cause).toBe("storage-unanswered");
		expect(github.checked).toEqual([]);
	});

	it("asks GitHub again after a wait that doubles each time it can't say, from about four minutes, and not a millisecond before", async () => {
		let random = spyOn(Math, "random").mockReturnValue(0.5);
		try {
			let asked = 0;
			let { storage, clock, advance, writer } = await laptopAndPhone({
				checkToken: async () => {
					asked++;
					throw new GitHubError("GitHub's token check is unavailable");
				},
			});
			let taking = writer();
			expect(await taking.restoreSealed()).toBe(2);
			await storage.githubRefusals.pend("U_test", clock(), "github-unanswered");
			await taking.settlePending();
			expect(asked).toBe(1);
			// Five minutes, three quarters of it: 3.75 minutes.
			advance(3.75 * 60_000 - 1);
			await taking.settlePending();
			expect(asked).toBe(1);
			advance(1);
			await taking.settlePending();
			expect(asked).toBe(2);
			// Then ten minutes, three quarters of it.
			advance(7.5 * 60_000 - 1);
			await taking.settlePending();
			expect(asked).toBe(2);
			advance(1);
			await taking.settlePending();
			expect(asked).toBe(3);
		} finally {
			random.mockRestore();
		}
	});

	it("waits again from the start once GitHub answered for a person whose refusal pends again", async () => {
		let random = spyOn(Math, "random").mockReturnValue(0.5);
		try {
			let answering = false;
			let asked = 0;
			let { storage, clock, advance, github, writer } = await laptopAndPhone({
				checkToken: async token => {
					asked++;
					if (!answering) throw new GitHubError("GitHub's token check is unavailable");
					return github.checkToken(token);
				},
			});
			let taking = writer();
			expect(await taking.restoreSealed()).toBe(2);
			await storage.githubRefusals.pend("U_test", clock(), "github-unanswered");
			await taking.settlePending();
			advance(3.75 * 60_000);
			answering = true;
			await taking.settlePending();
			expect(asked).toBe(2);
			expect(await storage.githubRefusals.pending("U_test")).toBeUndefined();
			// Pending again, and GitHub can't say: the first wait again, not the second.
			answering = false;
			advance(1);
			await storage.githubRefusals.pend("U_test", clock(), "github-unanswered");
			await taking.settlePending();
			expect(asked).toBe(3);
			advance(3.75 * 60_000);
			await taking.settlePending();
			expect(asked).toBe(4);
		} finally {
			random.mockRestore();
		}
	});

	it("refreshes a person's sign-in as usual once the refusal of theirs pending 24 hours was recorded", async () => {
		let { storage, clock, advance, github, writer } = await laptopAndPhone();
		let taking = writer();
		expect(await taking.restoreSealed()).toBe(2);
		await storage.githubRefusals.pend("U_test", clock(), "github-unanswered");
		advance(24 * 60 * 60 * 1_000);
		await taking.settlePending();
		expect(await storage.githubRefusals.refusedAt("U_test")).toEqual(clock());
		// They sign in again, and their new sign-in is refreshed as it nears its end.
		advance(1);
		let again = await taking.issue("U_test", github.grant("again"));
		advance(grant.accessExpiresIn * 1_000 - 60_000);
		expect((await taking.resolve(again.id))?.access.token).toMatch(/^ghu_rotated_/);
	});

	it("records a refusal pending 24 hours while another person's sign-in is being refreshed", async () => {
		let { storage, clock, advance, github } = await laptopAndPhone();
		await storage.users.put({ id: "U_other", login: "octo", avatarUrl: "", now: clock() });
		let answer = Promise.withResolvers<void>();
		let asked = Promise.withResolvers<void>();
		let taking = new Sessions(storage, true, clock, {
			persistence,
			refresh: async token => {
				if (token === "ghr_other") {
					asked.resolve();
					await answer.promise;
				}
				return github.refresh(token);
			},
			checkToken: github.checkToken,
		});
		expect(await taking.restoreSealed()).toBe(2);
		let other = await taking.issue("U_other", github.grant("other"));
		await storage.githubRefusals.pend("U_test", clock(), "github-unanswered");
		advance(24 * 60 * 60 * 1_000);
		// octo's refresh is under way; mona's refusal is recorded all the same.
		let using = taking.resolve(other.id);
		await asked.promise;
		await taking.settlePending();
		expect(await storage.githubRefusals.refusedAt("U_test")).toEqual(clock());
		answer.resolve();
		await using;
	});

	it("ends a refused login here alone, recording no refusal pending and ending none, where the writer lease passes as GitHub is asked", async () => {
		for (let answer of ["GitHub can't say", "GitHub takes the phone's token"] as const) {
			let writing = true;
			let { storage, clock, advance, github, laptop } = await laptopAndPhone();
			await github.refresh("ghr_laptop");
			let taking = new Sessions(storage, true, clock, {
				persistence,
				refresh: github.refresh,
				checkToken: async token => {
					writing = false;
					if (answer === "GitHub can't say") {
						throw new GitHubError("GitHub's token check is unavailable");
					}
					return github.checkToken(token);
				},
				writer: () => writing,
			});
			expect(await taking.restoreSealed()).toBe(2);
			if (answer === "GitHub takes the phone's token") {
				await storage.githubRefusals.pend("U_test", clock(), "github-unanswered");
			}
			advance(63 * 60_000);
			expect(await taking.resolve(laptop.id)).toBeUndefined();
			// Storage keeps it for the next writer, and the refusal stays as it was.
			expect(await storage.sessions.get(laptop.id, clock())).toBeDefined();
			expect({ answer, pending: await storage.githubRefusals.pending("U_test") !== undefined })
				.toEqual({ answer, pending: answer === "GitHub takes the phone's token" });
		}
	});

	it("holding the writer lease, ends a refusal pending from before GitHub still took another of the person's tokens", async () => {
		let { storage, clock, advance, github, laptop } = await laptopAndPhone();
		await github.refresh("ghr_laptop");
		let held = (await storage.leases.acquire("writer", "taking", 24 * 60 * 60 * 1_000))!;
		let taking = new Sessions(storage, true, clock, {
			persistence,
			refresh: github.refresh,
			checkToken: github.checkToken,
			writer: () => true,
			lease: () => held,
		});
		expect(await taking.restoreSealed()).toBe(2);
		await storage.githubRefusals.pend("U_test", clock(), "github-unanswered");
		advance(63 * 60_000);
		expect(await taking.resolve(laptop.id)).toBeUndefined();
		expect(await storage.githubRefusals.status("U_test")).toEqual({});
	});
	it("ends a refused login alone, as GitHub still takes another sign-in of the person's, leaving no refusal of theirs pending", async () => {
		let { storage, advance, github, laptop, phone, writer } = await laptopAndPhone();
		await github.refresh("ghr_laptop");
		let taking = writer();
		expect(await taking.restoreSealed()).toBe(2);
		advance(63 * 60_000);
		expect(await taking.resolve(laptop.id)).toBeUndefined();
		expect(await storage.githubRefusals.status("U_test")).toEqual({});
		expect(await taking.resolve(phone.id)).toBeDefined();
	});

	it("asks GitHub about none of another person's sign-ins when a person's refresh token is refused, though GitHub takes them", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		await storage.users.put({ id: "U_other", login: "octo", avatarUrl: "", now });
		let github = new GitHubTokens();
		let sessions = new Sessions(storage, true, clock, {
			persistence,
			refresh: github.refresh,
			checkToken: github.checkToken,
		});
		let mona = await sessions.issue("U_test", github.grant("mona"));
		now = new Date(now.getTime() + 60 * 60 * 1_000);
		let octo = await sessions.issue("U_other", github.grant("octo"));
		// The last writer spent mona's refresh token, and never stored what GitHub gave for it.
		await github.refresh("ghr_mona");
		now = new Date(now.getTime() + 7 * 60 * 60 * 1_000 - 60_000);
		expect(await sessions.resolve(mona.id)).toBeUndefined();
		expect(github.checked).toEqual([]);
		expect(await storage.githubRefusals.refusedAt("U_test")).toEqual(clock());
		expect(await sessions.resolve(octo.id)).toBeDefined();
	});

	it("takes another sign-in of the person's being refreshed here as GitHub's answer not known yet, asking storage nothing about it", async () => {
		let { storage, clock, advance, github, laptop, phone } = await laptopAndPhone();
		let answer = Promise.withResolvers<void>();
		let asked = Promise.withResolvers<void>();
		let taking = new Sessions(storage, true, clock, {
			persistence,
			// GitHub answers the phone's refresh late.
			refresh: async token => {
				if (token === "ghr_rotated_1") {
					asked.resolve();
					await answer.promise;
				}
				return github.refresh(token);
			},
			checkToken: github.checkToken,
		});
		expect(await taking.restoreSealed()).toBe(2);
		await github.refresh("ghr_laptop");
		advance(63 * 60_000);
		let using = taking.use((await taking.resolve(phone.id))!, async token => {
			if (token === "ghu_rotated_1") throw new GitHubError("Bad credentials", 401);
			return token;
		});
		await asked.promise;
		// Storage can't say anything about the phone meanwhile.
		let get = storage.sessions.get.bind(storage.sessions);
		storage.sessions.get = async (id, at) => {
			if (id === phone.id) throw new StorageError("unavailable", "database unavailable");
			return get(id, at);
		};
		expect(await taking.resolve(laptop.id)).toBeUndefined();
		storage.sessions.get = get;
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		expect((await storage.githubRefusals.pending("U_test"))?.cause).toBe("refreshing");
		expect(github.checked).toEqual([]);
		answer.resolve();
		expect((await using).value).toBe("ghu_rotated_3");
	});

	it("takes storage, or GitHub, not saying about another sign-in of the person's before the deadline as unsure, and says it was too slow", async () => {
		for (let slow of ["storage", "GitHub"] as const) {
			let real = Date.now;
			let skew = 0;
			let late = <T>() => {
				skew += 20_000;
				return new Promise<T>(() => {});
			};
			let { storage, advance, github, laptop, phone, writer } = await laptopAndPhone({
				checkToken: slow === "GitHub" ? () => late<boolean>() : undefined,
			});
			await github.refresh("ghr_laptop");
			let taking = writer();
			expect(await taking.restoreSealed()).toBe(2);
			advance(63 * 60_000);
			let get = storage.sessions.get.bind(storage.sessions);
			if (slow === "storage") {
				storage.sessions.get = async (id, at) => id === phone.id ? late() : get(id, at);
			}
			let now = spyOn(Date, "now").mockImplementation(() => real() + skew);
			let lines: string[];
			try {
				lines = await logged(() => taking.resolve(laptop.id));
			} finally {
				now.mockRestore();
				storage.sessions.get = get;
			}
			let why = slow === "storage"
				? "storage didn't say in time (too slow)"
				: "GitHub didn't say in time whether their authorization stands (too slow)";
			expect(lines).toContain(
				`[sessions] GitHub refused the refresh token of @mona's sign-in ${
					laptop.id.slice(0, 8)
				}…, which ends alone: ${why}`,
			);
			expect({ slow, cause: (await storage.githubRefusals.pending("U_test"))?.cause }).toEqual({
				slow,
				cause: slow === "storage" ? "storage-unanswered" : "github-unanswered",
			});
			expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		}
	});

	it("asks GitHub about no other sign-in whose access token has five minutes or less left, and about one with a millisecond more", async () => {
		for (let left of [5 * 60_000, 5 * 60_000 + 1]) {
			let { advance, github, laptop, writer } = await laptopAndPhone();
			await github.refresh("ghr_laptop");
			let taking = writer();
			expect(await taking.restoreSealed()).toBe(2);
			// The phone's access token, refreshed as the fixture began, runs out eight hours after.
			advance(8 * 60 * 60 * 1_000 - left);
			expect(await taking.resolve(laptop.id)).toBeUndefined();
			expect({ left, checked: github.checked }).toEqual({
				left,
				checked: left > 5 * 60_000 ? ["ghu_rotated_1"] : [],
			});
		}
	});

	it("takes no refusal as the person's from another sign-in that changed here while GitHub was asked about it", async () => {
		let taking: Sessions | undefined;
		let { storage, advance, github, laptop, phone, writer } = await laptopAndPhone({
			// As GitHub is asked about the phone's token, the phone is refreshed here, a moment later.
			checkToken: async token => {
				advance(1);
				await taking!.use((await taking!.resolve(phone.id))!, async current => {
					if (current === token) throw new GitHubError("Bad credentials", 401);
					return current;
				});
				return github.checkToken(token);
			},
		});
		await github.refresh("ghr_laptop");
		taking = writer();
		expect(await taking.restoreSealed()).toBe(2);
		advance(63 * 60_000);
		let lines = await logged(() => taking!.resolve(laptop.id));
		expect(lines).toContain(
			`[sessions] GitHub refused the refresh token of @mona's sign-in ${
				laptop.id.slice(0, 8)
			}…, which ends alone: a sign-in of theirs changed while GitHub was asked`,
		);
		// The phone's refresh, after GitHub was asked, is GitHub taking their authorization.
		expect(await storage.githubRefusals.status("U_test")).toEqual({});
		expect((await taking.resolve(phone.id))?.access.token).toBe("ghu_rotated_3");
	});

	it("keeps a sign-in GitHub said no to at the revision storage keeps where another changed before it was kept, so its next refresh lands", async () => {
		let leaving: Sessions | undefined;
		let { storage, clock, advance, github, laptop, phone } = await laptopAndPhone();
		leaving = new Sessions(storage, true, clock, { persistence, refresh: github.refresh });
		advance(60_000);
		let tablet = await leaving.issue("U_test", github.grant("tablet"));
		expect(await leaving.restoreSealed()).toBe(2);
		let taking = new Sessions(storage, true, clock, {
			persistence,
			refresh: github.refresh,
			// GitHub answers, wrongly, that it doesn't know the tablet's token; while it is asked about
			// the phone's, the last writer refreshes the phone and stores it.
			checkToken: async token => {
				if (token === "ghu_tablet") return false;
				if (token === "ghu_rotated_1") {
					await leaving!.use((await leaving!.resolve(phone.id))!, async current => {
						if (current === "ghu_rotated_1") throw new GitHubError("Bad credentials", 401);
						return current;
					});
				}
				return github.checkToken(token);
			},
		});
		expect(await taking.restoreSealed()).toBe(3);
		await github.refresh("ghr_laptop");
		advance(62 * 60_000);
		let lines = await logged(() => taking.resolve(laptop.id));
		expect(lines).toContain(
			`[sessions] GitHub refused the refresh token of @mona's sign-in ${
				laptop.id.slice(0, 8)
			}…, which ends alone: a sign-in of theirs changed while GitHub was asked`,
		);
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		expect((await storage.githubRefusals.pending("U_test"))?.cause).toBe("changed");
		let used = await taking.use((await taking.resolve(tablet.id))!, async token => {
			if (token === "ghu_tablet") throw new GitHubError("Bad credentials", 401);
			return token;
		});
		expect(used.value).toBe("ghu_rotated_4");
	});

	it("records no refusal for a pending one where the person's last sign-in ends as GitHub is asked about it", async () => {
		let { storage, clock, github, laptop, phone, writer } = await laptopAndPhone();
		let taking = writer();
		expect(await taking.restoreSealed()).toBe(2);
		await taking.end(laptop.id);
		await storage.githubRefusals.pend("U_test", clock(), "github-unanswered");
		// They sign out of the phone as storage is read about it.
		let get = storage.sessions.get.bind(storage.sessions);
		let signedOut: Promise<void> | undefined;
		storage.sessions.get = async (id, at) => {
			if (id === phone.id) signedOut ??= taking.end(phone.id);
			return get(id, at);
		};
		await taking.settlePending();
		await signedOut;
		storage.sessions.get = get;
		expect(github.checked).toEqual([]);
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		expect(await storage.githubRefusals.pending("U_test")).toBeDefined();
	});

	it("asks GitHub nothing about a pending refusal from a process past its writer lease, however fresh", async () => {
		let { storage, clock, github } = await laptopAndPhone();
		let past = new Sessions(storage, true, clock, {
			persistence,
			refresh: github.refresh,
			checkToken: github.checkToken,
			writer: () => false,
		});
		expect(await past.restoreSealed()).toBe(2);
		await storage.githubRefusals.pend("U_test", clock(), "github-unanswered");
		await past.settlePending();
		expect(github.checked).toEqual([]);
		expect(await storage.githubRefusals.pending("U_test")).toBeDefined();
	});

	it("says in the log why a pending refusal couldn't be settled, keeping the sign-ins it reserved at the revision storage keeps, so their next refresh lands", async () => {
		let { storage, clock, advance, github } = await laptopAndPhone();
		let leaving = new Sessions(storage, true, clock, { persistence, refresh: github.refresh });
		advance(60_000);
		let tablet = await leaving.issue("U_test", github.grant("tablet"));
		let taking = new Sessions(storage, true, clock, {
			persistence,
			refresh: github.refresh,
			// GitHub answers, wrongly, that it doesn't know any of their tokens.
			checkToken: async () => false,
		});
		expect(await taking.restoreSealed()).toBe(3);
		await storage.githubRefusals.pend("U_test", clock(), "github-unanswered");
		// Storage takes the tablet's and the laptop's reservations, then fails.
		let rotate = storage.sessions.rotate.bind(storage.sessions);
		let reserved = 0;
		storage.sessions.rotate = async (...args) => {
			if (++reserved === 3) throw new StorageError("unavailable", "database unavailable");
			return rotate(...args);
		};
		let lines = await logged(() => taking.settlePending());
		storage.sessions.rotate = rotate;
		expect(lines).toContain(
			"[sessions] could not settle a pending GitHub refusal - database unavailable",
		);
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		let used = await taking.use((await taking.resolve(tablet.id))!, async token => {
			if (token === "ghu_tablet") throw new GitHubError("Bad credentials", 401);
			return token;
		});
		expect(used.value).toBe("ghu_rotated_2");
	});

	it("lets a person's sign-ins refresh while GitHub is asked about their pending refusal", async () => {
		let taking: Sessions | undefined;
		let refreshed: string | undefined;
		let { storage, clock, advance, github, phone, writer } = await laptopAndPhone({
			// The phone is used, and refreshed, as GitHub is asked about the laptop's token.
			checkToken: async token => {
				if (token === "ghu_laptop") {
					let used = await taking!.use((await taking!.resolve(phone.id))!, async current => {
						if (current === "ghu_rotated_1") throw new GitHubError("Bad credentials", 401);
						return current;
					});
					refreshed = used.value;
				}
				return github.checkToken(token);
			},
		});
		taking = writer();
		expect(await taking.restoreSealed()).toBe(2);
		await storage.githubRefusals.pend("U_test", clock(), "github-unanswered");
		advance(1);
		await taking.settlePending();
		expect(refreshed).toBe("ghu_rotated_2");
		expect(await storage.githubRefusals.status("U_test")).toEqual({});
	});

	it("refreshes a person's sign-in near its end, where their refusal pending 24 hours waits for a refresh of another, and says in the log where that fails", async () => {
		let { storage, clock, advance, github, phone } = await laptopAndPhone();
		let answer = Promise.withResolvers<void>();
		let asked = Promise.withResolvers<void>();
		let tried: string[] = [];
		let taking = new Sessions(storage, true, clock, {
			persistence,
			// GitHub answers the phone's refresh late, and no other.
			refresh: async token => {
				tried.push(token);
				if (token !== "ghr_rotated_1") throw new GitHubError("GitHub OAuth is unavailable");
				asked.resolve();
				await answer.promise;
				return github.refresh(token);
			},
			checkToken: async () => {
				throw new GitHubError("GitHub's token check is unavailable");
			},
		});
		expect(await taking.restoreSealed()).toBe(2);
		await storage.githubRefusals.pend("U_test", clock(), "github-unanswered");
		advance(24 * 60 * 60 * 1_000);
		let using = taking.resolve(phone.id);
		await asked.promise;
		let lines = await logged(() => taking.settlePending());
		expect(tried).toEqual(["ghr_rotated_1", "ghr_laptop"]);
		expect(lines).toContain(
			"[sessions] could not refresh a sign-in to ask GitHub about a pending refusal - GitHub OAuth is unavailable",
		);
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		answer.resolve();
		expect(await using).toBeDefined();
	});

	it("refreshes, to ask GitHub about a person's pending refusal, their newest sign-in with five minutes or less left, and none of another person's", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		await storage.users.put({ id: "U_other", login: "octo", avatarUrl: "", now });
		let github = new GitHubTokens();
		let tried: string[] = [];
		let sessions = new Sessions(storage, true, clock, {
			persistence,
			refresh: async token => {
				tried.push(token);
				return github.refresh(token);
			},
			checkToken: async () => {
				throw new GitHubError("GitHub's token check is unavailable");
			},
		});
		// mona's laptop has an hour's access token, the desktop she signs in on after it eight hours';
		// octo signs in last, with a token running out just before the laptop's.
		await sessions.issue("U_test", { ...github.grant("laptop"), accessExpiresIn: 3_600 });
		now = new Date(now.getTime() + 1);
		await sessions.issue("U_test", github.grant("desktop"));
		now = new Date(now.getTime() + 1);
		await sessions.issue("U_other", { ...github.grant("octo"), accessExpiresIn: 3_599 });
		// The laptop's access token has exactly five minutes left.
		now = new Date(now.getTime() - 2 + HOUR - 5 * 60_000);
		await storage.githubRefusals.pend("U_test", clock(), "github-unanswered");
		await sessions.settlePending();
		expect(tried).toEqual(["ghr_laptop"]);
	});
	it("says in the log where storage can't end a refusal pending from before GitHub still took another token of the person's, and ends the refused login alone all the same", async () => {
		let { storage, clock, advance, github, laptop, phone, writer } = await laptopAndPhone();
		await github.refresh("ghr_laptop");
		let taking = writer();
		expect(await taking.restoreSealed()).toBe(2);
		await storage.githubRefusals.pend("U_test", clock(), "github-unanswered");
		advance(63 * 60_000);
		storage.githubRefusals.settle = async () => {
			throw new StorageError("unavailable", "database unavailable");
		};
		let lines = await logged(() => taking.resolve(laptop.id));
		expect(lines).toContain(
			"[sessions] could not end a GitHub refusal Chopin couldn't confirm - database unavailable",
		);
		expect(await storage.sessions.get(laptop.id, clock())).toBeUndefined();
		expect(await storage.githubRefusals.pending("U_test")).toBeDefined();
		expect(await taking.resolve(phone.id)).toBeDefined();
	});
	it("records no refusal for a pending one where a sign-in GitHub said no to changed before it was kept, and asks again only after a wait", async () => {
		let leaving: Sessions | undefined;
		let checks = 0;
		let { storage, clock, github, phone } = await laptopAndPhone();
		leaving = new Sessions(storage, true, clock, { persistence, refresh: github.refresh });
		expect(await leaving.restoreSealed()).toBe(2);
		let taking = new Sessions(storage, true, clock, {
			persistence,
			refresh: github.refresh,
			// GitHub answers, wrongly, that it doesn't know their tokens; as it is asked about the
			// phone's, the last writer refreshes the phone and stores it.
			checkToken: async token => {
				checks++;
				if (token === "ghu_rotated_1") {
					await leaving!.use((await leaving!.resolve(phone.id))!, async current => {
						if (current === "ghu_rotated_1") throw new GitHubError("Bad credentials", 401);
						return current;
					});
				}
				return false;
			},
		});
		expect(await taking.restoreSealed()).toBe(2);
		await storage.githubRefusals.pend("U_test", clock(), "github-unanswered");
		await taking.settlePending();
		expect(checks).toBe(2);
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		expect(await storage.githubRefusals.pending("U_test")).toBeDefined();
		await taking.settlePending();
		expect(checks).toBe(2);
		expect((await taking.resolve(phone.id))?.access.token).toBe("ghu_rotated_2");
	});

	/**
	 * mona signed in on a phone, a laptop and a tablet, an hour apart, through a writer that stored
	 * them; each access token lasts eight hours, or the hours given. `writer` takes over and restores
	 * them, asking GitHub with `checkToken`.
	 */
	async function phoneLaptopTablet(tabletHours = 8) {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		let advance = (ms: number) => {
			now = new Date(now.getTime() + ms);
		};
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let github = new GitHubTokens();
		let leaving = new Sessions(storage, true, clock, { persistence, refresh: github.refresh });
		let phone = await leaving.issue("U_test", github.grant("phone"));
		advance(HOUR);
		let laptop = await leaving.issue("U_test", github.grant("laptop"));
		advance(HOUR);
		let tablet = await leaving.issue("U_test", {
			...github.grant("tablet"),
			accessExpiresIn: tabletHours * 60 * 60,
		});
		let writer = (checkToken: (accessToken: string) => Promise<boolean>) =>
			new Sessions(storage, true, clock, { persistence, refresh: github.refresh, checkToken });
		return { storage, clock, advance, github, phone, laptop, tablet, writer };
	}

	it("records GitHub refusing a person as of the latest of their sign-ins it refused, though one of those ended alone before", async () => {
		let { storage, clock, advance, github, phone, laptop, tablet, writer } =
			await phoneLaptopTablet();
		let taking = writer(github.checkToken);
		expect(await taking.restoreSealed()).toBe(3);
		// The last writer lost what GitHub answered for the laptop, which ends alone as GitHub takes
		// the tablet's token.
		await github.refresh("ghr_laptop");
		advance(7 * HOUR - 60_000);
		expect(await taking.resolve(laptop.id)).toBeUndefined();
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		// Then GitHub refuses them: the phone's refresh, and the tablet's token.
		github.revokeAuthorization();
		expect(await taking.resolve(phone.id)).toBeUndefined();
		expect(await storage.githubRefusals.refusedAt("U_test")).toEqual(clock());
		expect(await storage.sessions.get(tablet.id, clock())).toBeUndefined();
	});

	it("records GitHub refusing a person from their last sign-in as of the latest one of theirs that ended alone before, whichever ended first", async () => {
		for (let first of ["laptop", "tablet"] as const) {
			let { storage, clock, advance, github, phone, laptop, tablet, writer } =
				await phoneLaptopTablet(first === "tablet" ? 3 : 8);
			let taking = writer(async () => {
				throw new GitHubError("GitHub's token check is unavailable");
			});
			expect(await taking.restoreSealed()).toBe(3);
			// The last writer lost what GitHub answered for the laptop and the tablet, which end alone
			// as their access tokens near their ends, the tablet's first where it has three hours.
			await github.refresh("ghr_laptop");
			await github.refresh("ghr_tablet");
			let ends = first === "laptop"
				? [[laptop.id, 7 * HOUR - 60_000], [tablet.id, HOUR]] as const
				: [[tablet.id, 3 * HOUR - 60_000], [laptop.id, 4 * HOUR]] as const;
			for (let [id, after] of ends) {
				advance(after);
				expect(await taking.resolve(id)).toBeUndefined();
			}
			expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
			// GitHub refuses the phone's refresh, with no other sign-in of theirs left to ask about.
			github.revokeAuthorization();
			expect(await taking.resolve(phone.id)).toBeUndefined();
			expect({ first, refused: await storage.githubRefusals.refusedAt("U_test") }).toEqual({
				first,
				refused: clock(),
			});
		}
	});

	it("decides one person's refusals one at a time, also one that comes once an earlier one is done while another still waits", async () => {
		let started = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		let answer = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		let checks = 0;
		let asking = 0;
		let overlapped = false;
		let { storage, clock, advance, github } = await laptopAndPhone();
		// The database's clock, read apart from this process's.
		let adapter: StorageAdapter = storage;
		adapter.now = async () => clock();
		// Settles at the next reading of this process's clock: the one a sweep takes as it begins to
		// decide for a person, right before its decision waits its turn.
		let reading: (() => void) | undefined;
		let deciding = () => {
			let told = Promise.withResolvers<void>();
			reading = told.resolve;
			return told.promise;
		};
		let taking = new Sessions(storage, true, () => {
			let told = reading;
			reading = undefined;
			told?.();
			return clock();
		}, {
			persistence,
			refresh: github.refresh,
			// GitHub answers the first two checks late, and can't say.
			checkToken: async () => {
				let check = checks++;
				if (asking++ > 0) overlapped = true;
				try {
					started[check]?.resolve();
					await answer[check]?.promise;
					throw new GitHubError("GitHub's token check is unavailable");
				} finally {
					asking--;
				}
			},
		});
		expect(await taking.restoreSealed()).toBe(2);
		await storage.githubRefusals.pend("U_test", clock(), "github-unanswered");
		let first = taking.settlePending();
		await started[0]!.promise;
		// A second sweep's decision waits for the first's, asking GitHub nothing meanwhile.
		let queued = deciding();
		let second = taking.settlePending();
		await queued;
		expect(checks).toBe(1);
		answer[0]!.resolve();
		await first;
		await started[1]!.promise;
		// The refusal has pended 24 hours as the second sweep waits for GitHub: a third sweep's decision
		// waits its turn too. What a third deciding at once would do meanwhile is all in memory: one
		// turn of the event loop gives it room to record the refusal.
		advance(24 * 60 * 60 * 1_000);
		queued = deciding();
		let third = taking.settlePending();
		await queued;
		await Bun.sleep(0);
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		answer[1]!.resolve();
		await Promise.all([second, third]);
		expect(await storage.githubRefusals.refusedAt("U_test")).toEqual(clock());
		expect(overlapped).toBe(false);
	});

	it("asks GitHub nothing for a refused sign-in they signed out of before its decision's turn came, behind another of the person's", async () => {
		let started = Promise.withResolvers<void>();
		let answer = Promise.withResolvers<void>();
		let refreshing = Promise.withResolvers<void>();
		let checks = 0;
		let { storage, clock, github, phone } = await laptopAndPhone();
		let taking = new Sessions(storage, true, clock, {
			persistence,
			refresh: async token => {
				if (token === "ghr_rotated_1") refreshing.resolve();
				return github.refresh(token);
			},
			// GitHub answers the first check late, and can't say.
			checkToken: async () => {
				if (checks++ === 0) {
					started.resolve();
					await answer.promise;
				}
				throw new GitHubError("GitHub's token check is unavailable");
			},
		});
		expect(await taking.restoreSealed()).toBe(2);
		await storage.githubRefusals.pend("U_test", clock(), "github-unanswered");
		let sweep = taking.settlePending();
		await started.promise;
		// The last writer lost what GitHub answered for the phone: its refresh is refused, and its
		// decision can't come before the sweep's. Once GitHub is asked for it, they sign out of it.
		await github.refresh("ghr_rotated_1");
		let using = taking.use((await taking.resolve(phone.id))!, async token => {
			if (token === "ghu_rotated_1") throw new GitHubError("Bad credentials", 401);
			return token;
		}).catch((error: unknown) => error);
		await refreshing.promise;
		await taking.end(phone.id);
		answer.resolve();
		await sweep;
		expect(await using).toBeInstanceOf(GitHubError);
		expect(checks).toBe(1);
	});

	it("records a refusal pending 24 hours though a refresh of a sign-in they signed out of is still under way", async () => {
		let { storage, clock, advance, github, phone } = await laptopAndPhone();
		let answer = Promise.withResolvers<void>();
		let asked = Promise.withResolvers<void>();
		let taking = new Sessions(storage, true, clock, {
			persistence,
			// GitHub answers the phone's refresh late.
			refresh: async token => {
				if (token === "ghr_rotated_1") {
					asked.resolve();
					await answer.promise;
				}
				return github.refresh(token);
			},
			checkToken: github.checkToken,
		});
		expect(await taking.restoreSealed()).toBe(2);
		await storage.githubRefusals.pend("U_test", clock(), "github-unanswered");
		advance(24 * 60 * 60 * 1_000);
		let using = taking.resolve(phone.id).catch(() => undefined);
		await asked.promise;
		await taking.end(phone.id);
		await taking.settlePending();
		expect(await storage.githubRefusals.refusedAt("U_test")).toEqual(clock());
		answer.resolve();
		expect(await using).toBeUndefined();
	});

	it("records GitHub refusing a person as of an admission check that took the refused sign-in's token while GitHub was asked, though they signed in again since the others", async () => {
		let { storage, clock, advance, github, phone, laptop, tablet } = await phoneLaptopTablet();
		// They signed out of the tablet, their latest sign-in.
		let leaving = new Sessions(storage, true, clock, { persistence, refresh: github.refresh });
		expect(await leaving.restoreSealed()).toBe(3);
		await leaving.end(tablet.id);
		let admitting = Promise.withResolvers<void>();
		let checking: Promise<unknown> | undefined;
		let taking = new Sessions(storage, true, clock, {
			persistence,
			refresh: github.refresh,
			// The admission check of the phone's token answers as GitHub is asked about the laptop's;
			// the laptop's never answers.
			authorize: async (_user, accessToken) => {
				if (accessToken === "ghu_laptop") return new Promise<boolean>(() => {});
				await admitting.promise;
				return true;
			},
			checkToken: async token => {
				admitting.resolve();
				await checking;
				return github.checkToken(token);
			},
		});
		expect(await taking.restoreSealed()).toBe(2);
		advance(60 * 60_000);
		checking = taking.resolve(phone.id);
		// GitHub refused their authorization: the phone's token is refused, and its refresh too.
		github.revokeAuthorization();
		let using = taking.use((await taking.inspect(phone.id))!, async () => {
			throw new GitHubError("Bad credentials", 401);
		}).catch((error: unknown) => error);
		await Promise.all([checking, using]);
		expect(await storage.githubRefusals.refusedAt("U_test")).toEqual(clock());
		expect(await storage.sessions.get(laptop.id, clock())).toBeUndefined();
	});
});

describe("GitHub's refusals, ordered on the database's clock", () => {
	/** What `work` says on `console.info` and `console.warn`, in order. */
	async function logged(work: () => Promise<unknown>): Promise<string[]> {
		let lines: string[] = [];
		let info = spyOn(console, "info").mockImplementation((...parts) =>
			void lines.push(parts.join(" "))
		);
		let warn = spyOn(console, "warn").mockImplementation((...parts) =>
			void lines.push(parts.join(" "))
		);
		try {
			await work();
		} finally {
			info.mockRestore();
			warn.mockRestore();
		}
		return lines;
	}

	it("keeps a refusal pending that began after GitHub was asked for a refresh, though this process's clock runs a minute ahead", async () => {
		let { storage, clock, advance, github, phone } = await laptopAndPhone();
		// The database's clock, which every process reads alike, a minute behind this one's.
		let adapter: StorageAdapter = storage;
		adapter.now = async () => new Date(clock().getTime() - 60_000);
		let answer = Promise.withResolvers<void>();
		let asked = Promise.withResolvers<void>();
		let taking = new Sessions(storage, true, clock, {
			persistence,
			// GitHub takes the phone's refresh token, and answers late.
			refresh: async token => {
				asked.resolve();
				await answer.promise;
				return github.refresh(token);
			},
			checkToken: github.checkToken,
		});
		expect(await taking.restoreSealed()).toBe(2);
		// Five minutes after the leaving writer's last refresh of it, the phone is refreshed here.
		advance(5 * 60_000);
		let using = taking.use((await taking.resolve(phone.id))!, async token => {
			if (token === "ghu_rotated_1") throw new GitHubError("Bad credentials", 401);
			return token;
		});
		await asked.promise;
		// Ten seconds after GitHub was asked, GitHub's webhook says they revoked the App, which GitHub
		// can't confirm yet: pending as of then, on the database's clock.
		advance(10_000);
		await storage.githubRefusals.pend("U_test", await adapter.now(), "webhook-unconfirmed");
		answer.resolve();
		expect((await using).value).toBe("ghu_rotated_2");
		// GitHub took the refresh token before the revocation it reported: that says nothing of it.
		expect((await storage.githubRefusals.pending("U_test"))?.cause).toBe("webhook-unconfirmed");
	});

	it("ends alone, recording no refusal, a login GitHub last took before they signed in again elsewhere, though this process's clock runs a minute ahead", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		// The database's clock, which every process reads alike, a minute behind this one's.
		let adapter: StorageAdapter = storage;
		adapter.now = async () => new Date(now.getTime() - 60_000);
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let github = new GitHubTokens();
		let here = new Sessions(storage, true, clock, {
			persistence,
			refresh: github.refresh,
			checkToken: github.checkToken,
		});
		let tab = await here.issue("U_test", github.grant("tab"));
		// GitHub takes the tab's refresh token as its access token nears its end.
		now = new Date(now.getTime() + grant.accessExpiresIn * 1_000 - 60_000);
		expect((await here.resolve(tab.id))?.access.token).toBe("ghu_rotated_1");
		// Thirty seconds later they sign in again through another process.
		now = new Date(now.getTime() + 30_000);
		let elsewhere = new Sessions(storage, true, clock, { persistence });
		let laptop = await elsewhere.issue("U_test", github.grant("laptop"), await adapter.now());
		// The tab, left open, is refused next: the last writer spent its refresh token.
		await github.refresh("ghr_rotated_1");
		await here.use((await here.resolve(tab.id))!, async () => {
			throw new GitHubError("Bad credentials", 401);
		}).catch(() => undefined);
		expect(await storage.sessions.get(tab.id, clock())).toBeUndefined();
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		expect(await storage.sessions.get(laptop.id, clock())).toBeDefined();
	});

	it("reads the database's clock for admission checks at most every 30 seconds, and no sooner where it can't", async () => {
		for (let answering of [true, false]) {
			let storage = new MemoryStorage();
			let now = new Date("2026-08-13T12:00:00.000Z");
			let reads = 0;
			let adapter: StorageAdapter = storage;
			adapter.now = async () => {
				reads++;
				if (!answering && reads > 1) throw new StorageError("unavailable", "database unavailable");
				return now;
			};
			await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
			let sessions = new Sessions(storage, true, () => now, {
				persistence,
				authorize: async () => true,
			});
			let issued = await sessions.issue("U_test", grant);
			let monotonic = 1_000_000;
			let elapsed = spyOn(performance, "now").mockImplementation(() => monotonic);
			try {
				reads = 1;
				for (let at of [0, 1, 29_999, 30_000, 30_001]) {
					monotonic = 1_000_000 + at;
					expect(await sessions.resolve(issued.id)).toBeDefined();
				}
				// At the first, and 30 seconds on.
				expect({ answering, reads: reads - 1 }).toEqual({ answering, reads: 2 });
			} finally {
				elapsed.mockRestore();
			}
		}
	});

	it("dates an admission check between its reads of the database's clock by counting on from the last, so a sign-in authorized before that check keeps no refusal of the login from being recorded", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		let monotonic = 1_000_000;
		let later = (ms: number) => {
			now = new Date(now.getTime() + ms);
			monotonic += ms;
		};
		let adapter: StorageAdapter = storage;
		adapter.now = async () => now;
		let elapsed = spyOn(performance, "now").mockImplementation(() => monotonic);
		try {
			await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
			let github = new GitHubTokens();
			let here = new Sessions(storage, true, clock, {
				persistence,
				refresh: github.refresh,
				checkToken: github.checkToken,
				authorize: async () => true,
			});
			let tab = await here.issue("U_test", github.grant("tab"));
			expect(await here.resolve(tab.id)).toBeDefined();
			// Twenty seconds on, the tab passes an admission check without the database's clock read.
			later(20_000);
			expect(await here.resolve(tab.id)).toBeDefined();
			// They sign in again through another process, on a code whose exchange began 10 seconds
			// before that check; then GitHub refuses the tab's refresh token: they revoked the App.
			let elsewhere = new Sessions(storage, true, clock, { persistence });
			await elsewhere.issue("U_test", github.grant("laptop"), new Date(now.getTime() - 10_000));
			github.revokeAuthorization();
			await here.use((await here.resolve(tab.id))!, async () => {
				throw new GitHubError("Bad credentials", 401);
			}).catch(() => undefined);
			expect(await storage.githubRefusals.refusedAt("U_test")).toEqual(now);
		} finally {
			elapsed.mockRestore();
		}
	});

	it("takes a login and a sign-in a process whose clock ran ahead recorded as made when the next writer takes over, so a refusal recorded after covers them", async () => {
		let storage = new MemoryStorage();
		let start = new Date("2026-08-13T12:00:00.000Z");
		let at = (minutes: number) => new Date(start.getTime() + minutes * 60_000);
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now: start });
		// Before times were taken on the database's clock, a process ten minutes ahead signed them in.
		let ahead = await new Sessions(storage, true, () => at(10), { persistence }).issue(
			"U_test",
			grant,
		);
		// The database's clock, which every process reads alike, as the next writer takes over.
		let db = at(1);
		let adapter: StorageAdapter = storage;
		adapter.now = async () => db;
		let lines = await logged(async () => {
			expect(await new Sessions(storage, true, () => db, { persistence }).restoreSealed()).toBe(1);
		});
		expect(lines).toEqual(expect.arrayContaining([
			"[sessions] moved the GitHub refusal times of 1 person, recorded ahead of the database's clock, back to it",
			"[sessions] moved 1 sign-in, made ahead of the database's clock, back to it",
		]));
		expect((await storage.sessions.get(ahead.id, db))?.createdAt).toEqual(at(1));
		// GitHub's refusal of them is recorded a minute on, though they signed in ten minutes ahead,
		// and a sign-in a minute later lifts it.
		db = at(2);
		expect(await storage.githubRefusals.refuse("U_test", db, db)).toBe(true);
		await storage.githubRefusals.signedIn("U_test", at(3));
		// The writer after that doesn't take back the login the refusal covers.
		db = at(4);
		expect(await new Sessions(storage, true, () => db, { persistence }).restoreSealed()).toBe(0);
	});

	it("restores no login sealed before its times were taken on the database's clock for a person GitHub has refused, and tells its browser to sign in again", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		for (let [id, login] of [["U_test", "mona"], ["U_other", "octo"]] as const) {
			await storage.users.put({ id, login, avatarUrl: "", now });
		}
		// An earlier release sealed their logins on a clock two minutes ahead, saying nothing of it.
		let seal = CredentialSealer.prototype.seal;
		let sealing = spyOn(CredentialSealer.prototype, "seal").mockImplementation(
			function(this: CredentialSealer, aad, value) {
				let { clock: _clock, ...earlier } = value as Record<string, unknown>;
				return seal.call(this, aad, earlier);
			},
		);
		let earlier = new Sessions(storage, true, () => new Date(now.getTime() + 2 * 60_000), {
			persistence,
		});
		let mona: Awaited<ReturnType<Sessions["issue"]>>;
		let octo: Awaited<ReturnType<Sessions["issue"]>>;
		try {
			mona = await earlier.issue("U_test", grant);
			octo = await earlier.issue("U_other", grant);
		} finally {
			sealing.mockRestore();
		}
		// GitHub refused mona a minute later, as that release recorded it, and she signed in again
		// elsewhere since: her login reads as authorized after the refusal, which can't be so.
		now = new Date(now.getTime() + 60_000);
		expect(await storage.githubRefusals.refuse("U_test", now, new Date(now.getTime() + 60_000)))
			.toBe(true);
		now = new Date(now.getTime() + 2 * 60_000);
		await storage.githubRefusals.signedIn("U_test", now);
		let taking = new Sessions(storage, true, clock, { persistence });
		expect(await taking.restoreSealed()).toBe(1);
		let browser = (issued: { cookie: string }, secret?: string) => {
			let [name, value] = issued.cookie.split(";", 1)[0]!.split("=");
			let id = value!.split(".")[0];
			return new Request(`${persistence.origin}/api/session`, {
				headers: { cookie: `${name}=${secret ? `${id}.${secret}` : value}` },
			});
		};
		expect(await taking.authenticate(browser(mona))).toBeUndefined();
		expect(taking.signInAgain(browser(mona))).toBe(true);
		// Not for another secret under her login's ID, nor for octo, whom GitHub never refused.
		expect(taking.signInAgain(browser(mona, "bm90LWhlci1zZWNyZXQ"))).toBe(false);
		expect(await taking.authenticate(browser(octo))).toBeDefined();
		expect(taking.signInAgain(browser(octo))).toBe(false);
	});

	it("keeps a sign-in sealed before the database's clock was used as sealed before, though it moves to a new origin and is refreshed, so a refusal since still keeps it out", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let github = new GitHubTokens();
		// An earlier release sealed mona's sign-in on a clock two minutes ahead, saying nothing of it.
		let seal = CredentialSealer.prototype.seal;
		let sealing = spyOn(CredentialSealer.prototype, "seal").mockImplementation(
			function(this: CredentialSealer, aad, value) {
				let { clock: _clock, ...earlier } = value as Record<string, unknown>;
				return seal.call(this, aad, earlier);
			},
		);
		let issued: Awaited<ReturnType<Sessions["issue"]>>;
		try {
			issued = await new Sessions(storage, true, () => new Date(now.getTime() + 2 * 60_000), {
				persistence,
			}).issue("U_test", github.grant("mona"));
		} finally {
			sealing.mockRestore();
		}
		let request = new Request(`${persistence.origin}/api/session`, {
			headers: { cookie: issued.cookie.split(";", 1)[0]! },
		});
		// This release, at a new origin, opens it for its browser, storing it again under that origin,
		// and refreshes it, storing it again.
		let moved = {
			...persistence,
			origin: "https://chopin.example.com",
			previousOrigins: [persistence.origin],
		};
		let serving = new Sessions(storage, true, clock, {
			persistence: moved,
			refresh: github.refresh,
		});
		let held = (await serving.authenticate(request))!;
		expect((await storage.sessions.get(issued.id, now))?.credentials?.revision).toBe(2);
		await serving.use(held, async token => {
			if (token === "ghu_mona") throw new GitHubError("Bad credentials", 401);
			return token;
		});
		expect((await storage.sessions.get(issued.id, now))?.credentials?.revision).toBe(3);
		// GitHub refused her a minute after that release's clock said she signed in, and a sign-in
		// elsewhere lifted it.
		now = new Date(now.getTime() + 60_000);
		expect(await storage.githubRefusals.refuse("U_test", now, new Date(now.getTime() + 60_000)))
			.toBe(true);
		now = new Date(now.getTime() + 2 * 60_000);
		await storage.githubRefusals.signedIn("U_test", now);
		let next = new Sessions(storage, true, clock, { persistence: moved });
		expect(await next.restoreSealed()).toBe(0);
		expect(await next.authenticate(request)).toBeUndefined();
		expect(next.signInAgain(request)).toBe(true);
	});

	it("records a refusal pending 24 hours by the database's clock, though this process's clock runs an hour ahead", async () => {
		let { storage, clock, advance } = await laptopAndPhone();
		// The database's clock, which every process reads alike, an hour behind this one's.
		let adapter: StorageAdapter = storage;
		adapter.now = async () => new Date(clock().getTime() - 60 * 60_000);
		let taking = new Sessions(storage, true, clock, {
			persistence,
			refresh: async () => {
				throw new GitHubError("GitHub OAuth is unavailable");
			},
			checkToken: async () => {
				throw new GitHubError("GitHub's token check is unavailable");
			},
		});
		expect(await taking.restoreSealed()).toBe(2);
		advance(2 * 60 * 60_000);
		await storage.githubRefusals.pend("U_test", await adapter.now(), "github-unanswered");
		// Pending 23.5 hours on the database's clock, which this process's clock reads as 24.5.
		advance(23.5 * 60 * 60_000);
		await taking.settlePending();
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		advance(30 * 60_000);
		await taking.settlePending();
		expect(await storage.githubRefusals.refusedAt("U_test")).toEqual(await adapter.now());
	});
});

describe("revocations owed for ended sign-ins", () => {
	/** A writer of `storage` holding its own lease, revoking at GitHub into `revoked`. */
	async function writerOf(
		storage: MemoryStorage,
		clock: () => Date,
		options: Partial<ConstructorParameters<typeof Sessions>[3]> & { revoked: string[] },
	) {
		let lease = (await storage.leases.acquire(`writer-${crypto.randomUUID()}`, "owner", 60_000))!;
		let { revoked, ...rest } = options;
		return new Sessions(storage, true, clock, {
			persistence,
			revokeToken: async token => {
				revoked.push(token);
			},
			lease: () => lease,
			...rest,
		});
	}

	it("revokes a sign-in signed out everywhere while Key Vault couldn't open it, once Key Vault answers", async () => {
		let { key, state } = heldKeys();
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let vaulted = { ...persistence, vault: { key, seal: "key-vault" as const } };
		let first = new Sessions(storage, true, clock, { persistence: vaulted });
		await first.issue("U_test", { ...grant, accessToken: "ghu_vault" });
		// The next writer starts while Key Vault is down, and the person is signed out everywhere.
		state.up = false;
		let revoked: string[] = [];
		let next = await writerOf(storage, clock, { persistence: vaulted, revoked });
		expect(await next.restoreSealed()).toBe(0);
		expect(await next.signOutEverywhere("U_test")).toBe(1);
		await next.revocations();
		expect(revoked).toEqual([]);
		// Still owed while Key Vault is down; revoked once it answers.
		let warn = spyOn(console, "warn").mockImplementation(() => {});
		expect(await next.revokeOwed()).toBe(0);
		warn.mockRestore();
		state.up = true;
		now = new Date(now.getTime() + 60 * 60_000);
		expect(await next.revokeOwed()).toBe(1);
		expect(revoked).toEqual(["ghu_vault"]);
		expect((await storage.revocationsOwed.count()).count).toBe(0);
	});

	it("leaves what a writer couldn't revoke as it drained to the next writer, which revokes it", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let github = new GitHubTokens();
		let revoked: string[] = [];
		let leaving = await writerOf(storage, clock, { refresh: github.refresh, revoked });
		let issued = await leaving.issue("U_test", github.grant("laptop"));
		let cookie = issued.cookie.split(";", 1)[0]!;
		let request = new Request(`${persistence.origin}/api/session`, { headers: { cookie } });
		// Its access token has run out as the writer drains; then the browser signs out there.
		now = new Date(now.getTime() + grant.accessExpiresIn * 1_000 + 60_000);
		leaving.stopRefreshing();
		expect(await leaving.revoke(request)).toBe(issued.id);
		await leaving.revocations();
		expect(revoked).toEqual([]);
		let next = await writerOf(storage, clock, { refresh: github.refresh, revoked });
		expect(await next.revokeOwed()).toBe(1);
		expect(revoked).toEqual(["ghu_rotated_1"]);
		expect((await storage.revocationsOwed.count()).count).toBe(0);
	});

	it("leaves a revocation it claimed but didn't ask GitHub for, as it drained meanwhile, to the next writer", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let github = new GitHubTokens();
		let revoked: string[] = [];
		let leaving = await writerOf(storage, clock, { refresh: github.refresh, revoked });
		let issued = await leaving.issue("U_test", github.grant("laptop"));
		let cookie = issued.cookie.split(";", 1)[0]!;
		let request = new Request(`${persistence.origin}/api/session`, { headers: { cookie } });
		// The writer starts draining just as it claims the refresh token, before GitHub is asked.
		let claim = storage.revocationsOwed.present;
		let claiming = spyOn(storage.revocationsOwed, "present").mockImplementation(async (...args) => {
			let claimed = await claim(...args);
			leaving.stopRefreshing();
			return claimed;
		});
		try {
			now = new Date(now.getTime() + grant.accessExpiresIn * 1_000 + 60_000);
			expect(await leaving.revoke(request)).toBe(issued.id);
			await leaving.revocations();
		} finally {
			claiming.mockRestore();
		}
		expect(revoked).toEqual([]);
		let next = await writerOf(storage, clock, { refresh: github.refresh, revoked });
		expect(await next.revokeOwed()).toBe(1);
		expect(revoked).toEqual(["ghu_rotated_1"]);
		expect((await storage.revocationsOwed.count()).count).toBe(0);
	});

	it("ends a grant GitHub no longer knows the access token of by its refresh token, though the sweeping writer's clock runs 10 minutes behind and calls that token unexpired", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		let behind = () => new Date(now.getTime() - 10 * 60_000);
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let github = new GitHubTokens();
		let asked: string[] = [];
		let revoked: string[] = [];
		let expiresAt = now.getTime() + grant.accessExpiresIn * 1_000;
		let options = {
			refresh: async (refreshToken: string) => {
				asked.push(refreshToken);
				return github.refresh(refreshToken);
			},
			// GitHub no longer knows the access token once it has run out, by GitHub's own clock.
			revokeToken: async (token: string) => {
				if (token === "ghu_laptop" && now.getTime() >= expiresAt) return "unknown" as const;
				revoked.push(token);
			},
			revoked,
		};
		let leaving = await writerOf(storage, clock, options);
		let issued = await leaving.issue("U_test", github.grant("laptop"));
		let cookie = issued.cookie.split(";", 1)[0]!;
		let request = new Request(`${persistence.origin}/api/session`, { headers: { cookie } });
		// Five minutes after its access token ran out, the browser signs out as the writer drains.
		now = new Date(expiresAt + 5 * 60_000);
		leaving.stopRefreshing();
		expect(await leaving.revoke(request)).toBe(issued.id);
		await leaving.revocations();
		expect(revoked).toEqual([]);
		// The next writer's clock runs 10 minutes behind: to it the access token has 5 minutes left.
		// GitHub doesn't know it, which proves nothing: the grant is ended by its refresh token.
		let next = await writerOf(storage, behind, options);
		expect(await next.revokeOwed()).toBe(1);
		expect(asked).toEqual(["ghr_laptop"]);
		expect(revoked).toEqual(["ghu_rotated_1"]);
		expect((await storage.revocationsOwed.count()).count).toBe(0);
		// GitHub takes the refresh token from nobody else.
		expect(
			await github.refresh("ghr_laptop").then(() => 200, (error: GitHubTokenError) => error.status),
		)
			.toBe(401);
	});

	it("presents a refresh token the sweeping writer's clock, 10 minutes ahead, calls run out, and revokes what GitHub gives for it", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		let ahead = () => new Date(now.getTime() + 10 * 60_000);
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let github = new GitHubTokens();
		let asked: string[] = [];
		let revoked: string[] = [];
		let options = {
			refresh: async (refreshToken: string) => {
				asked.push(refreshToken);
				return github.refresh(refreshToken);
			},
			revoked,
		};
		let leaving = await writerOf(storage, clock, options);
		// A grant whose refresh token runs out an hour after its access token.
		let given = { ...github.grant("laptop"), refreshExpiresIn: grant.accessExpiresIn + 60 * 60 };
		let issued = await leaving.issue("U_test", given);
		let cookie = issued.cookie.split(";", 1)[0]!;
		let request = new Request(`${persistence.origin}/api/session`, { headers: { cookie } });
		// Five minutes before its refresh token runs out, the browser signs out as the writer drains.
		now = new Date(now.getTime() + (given.refreshExpiresIn - 5 * 60) * 1_000);
		leaving.stopRefreshing();
		expect(await leaving.revoke(request)).toBe(issued.id);
		await leaving.revocations();
		// To the next writer, its clock 10 minutes ahead, that token ran out 5 minutes ago: it is
		// presented still, and GitHub, for which it has 5 minutes left, answers with a grant to revoke.
		let next = await writerOf(storage, ahead, options);
		expect(await next.revokeOwed()).toBe(1);
		expect(asked).toEqual(["ghr_laptop"]);
		expect(revoked).toEqual(["ghu_rotated_1"]);
		expect((await storage.revocationsOwed.count()).count).toBe(0);
	});

	it("ends a grant whose access token GitHub already revoked, and answers it no longer knows, by its refresh token, which GitHub then refuses or answers", async () => {
		for (let refusing of [true, false]) {
			let storage = new MemoryStorage();
			let now = new Date("2026-08-13T12:00:00.000Z");
			let clock = () => now;
			await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
			let github = new GitHubTokens();
			let asked: string[] = [];
			let revoked: string[] = [];
			let gone = new Set<string>();
			let writer = await writerOf(storage, clock, {
				refresh: async (refreshToken: string) => {
					asked.push(refreshToken);
					return github.refresh(refreshToken);
				},
				// GitHub revokes the access token the first time it is asked, and that answer is lost.
				// Where `refusing`, revoking it ended the grant's refresh token too.
				revokeToken: async (token: string) => {
					if (gone.has(token)) return "unknown" as const;
					gone.add(token);
					if (token !== "ghu_laptop") {
						revoked.push(token);
						return;
					}
					if (refusing) github.revokeAuthorization();
					throw new GitHubError("socket hang up", 502);
				},
				revoked,
			});
			let issued = await writer.issue("U_test", github.grant("laptop"));
			let cookie = issued.cookie.split(";", 1)[0]!;
			let request = new Request(`${persistence.origin}/api/session`, { headers: { cookie } });
			let paused = spyOn(Bun, "sleep").mockImplementation(async () => {});
			let warned = spyOn(console, "warn").mockImplementation(() => {});
			try {
				// An hour in, with seven hours left on the access token, the browser signs out.
				now = new Date(now.getTime() + 60 * 60_000);
				expect(await writer.revoke(request)).toBe(issued.id);
				await writer.revocations();
				// GitHub answering that it doesn't know the token proves nothing: the same pass ends the
				// grant by its refresh token.
				expect({ refusing, asked, revoked }).toEqual({
					refusing,
					asked: ["ghr_laptop"],
					revoked: refusing ? [] : ["ghu_rotated_1"],
				});
				expect((await storage.revocationsOwed.count()).count).toBe(0);
			} finally {
				paused.mockRestore();
				warned.mockRestore();
			}
		}
	});

	it("keeps a claim it took over but asked GitHub nothing for, as it drained meanwhile, so the next writer waits again and presents the token", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let github = new GitHubTokens();
		let asked: string[] = [];
		let revoked: string[] = [];
		let refresh = async (refreshToken: string) => {
			asked.push(refreshToken);
			return github.refresh(refreshToken);
		};
		// A renewal claims the refresh token, and its process stalls before its request goes out.
		let stalled = await writerOf(storage, clock, {
			refresh: () => new Promise<GitHubTokenGrant>(() => {}),
			revoked,
		});
		let issued = await stalled.issue("U_test", github.grant("laptop"));
		let cookie = issued.cookie.split(";", 1)[0]!;
		let request = new Request(`${persistence.origin}/api/session`, { headers: { cookie } });
		now = new Date(now.getTime() + grant.accessExpiresIn * 1_000 - 4 * 60_000);
		void stalled.resolve(issued.id);
		await Bun.sleep(1);
		// The next writer: the browser signs out while the access token still serves.
		let draining = await writerOf(storage, clock, { refresh, revoked });
		expect(await draining.restoreSealed()).toBe(1);
		expect(await draining.revoke(request)).toBe(issued.id);
		await draining.revocations();
		expect(revoked).toEqual(["ghu_laptop"]);
		let told = spyOn(console, "info").mockImplementation(() => {});
		try {
			// Two minutes on, it takes the renewal's claim over, and starts draining before GitHub is
			// asked.
			now = new Date(now.getTime() + 2 * 60_000 + 1_000);
			let reclaim = storage.revocationsOwed.reclaim;
			let reclaiming = spyOn(storage.revocationsOwed, "reclaim").mockImplementation(
				async (...args) => {
					let taken = await reclaim(...args);
					draining.stopRefreshing();
					return taken;
				},
			);
			try {
				expect(await draining.revokeOwed()).toBe(0);
			} finally {
				reclaiming.mockRestore();
			}
			expect(asked).toEqual([]);
			// Its claim still stands for the renewal, whose outcome nothing recorded: the next writer
			// neither ends what is owed by the access token that still serves, nor presents the token
			// before that claim has had its time.
			let next = await writerOf(storage, clock, { refresh, revoked });
			expect(await next.revokeOwed()).toBe(0);
			expect(asked).toEqual([]);
			expect(revoked).toEqual(["ghu_laptop"]);
			expect((await storage.revocationsOwed.count()).count).toBe(1);
			// Then it takes the claim over and presents the token, which the renewal never sent: what
			// GitHub gives for it is revoked.
			now = new Date(now.getTime() + 2 * 60_000 + 1_000);
			expect(await next.revokeOwed()).toBe(1);
			expect(asked).toEqual(["ghr_laptop"]);
			expect(revoked).toEqual(["ghu_laptop", "ghu_rotated_1"]);
			expect((await storage.revocationsOwed.count()).count).toBe(0);
		} finally {
			told.mockRestore();
		}
	});

	it("presents a refresh token a renewal claimed, whose answer died with its process, only once that renewal had its time, and takes GitHub's refusal as the end", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let github = new GitHubTokens();
		let asked: string[] = [];
		let revoked: string[] = [];
		let lost = new Promise<GitHubTokenGrant>(() => {});
		let leaving = await writerOf(storage, clock, {
			refresh: async refreshToken => {
				asked.push(refreshToken);
				await github.refresh(refreshToken);
				// GitHub spent it, and the answer never reaches the process.
				return lost;
			},
			revoked,
		});
		let issued = await leaving.issue("U_test", github.grant("laptop"));
		let cookie = issued.cookie.split(";", 1)[0]!;
		let request = new Request(`${persistence.origin}/api/session`, { headers: { cookie } });
		now = new Date(now.getTime() + grant.accessExpiresIn * 1_000 - 60_000);
		void leaving.resolve(issued.id);
		await Bun.sleep(1);
		// The next writer: the token runs out, and the browser signs out.
		let next = await writerOf(storage, clock, {
			refresh: async refreshToken => {
				asked.push(refreshToken);
				return github.refresh(refreshToken);
			},
			revoked,
		});
		expect(await next.restoreSealed()).toBe(1);
		now = new Date(now.getTime() + 60_000);
		expect(await next.revoke(request)).toBe(issued.id);
		await next.revocations();
		// Claimed by that renewal, it is left to it for a while: presented nowhere, and never taken for
		// done.
		expect(await next.revokeOwed()).toBe(0);
		expect(asked).toEqual(["ghr_laptop"]);
		expect((await storage.revocationsOwed.count()).count).toBe(1);
		// Nothing recorded that renewal's outcome since: the claim is taken over and the token
		// presented. GitHub refuses it, as that renewal spent it, which ends what is owed.
		now = new Date(now.getTime() + 2 * 60_000);
		expect(await next.revokeOwed()).toBe(1);
		expect(asked).toEqual(["ghr_laptop", "ghr_laptop"]);
		expect((await storage.revocationsOwed.count()).count).toBe(0);
	});
});

describe("refresh tokens presented to GitHub, across processes", () => {
	it("stay claimed where GitHub was asked and its answer didn't come, so no process presents them again", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let github = new GitHubTokens();
		let asked: string[] = [];
		let leaving = new Sessions(storage, true, clock, {
			persistence,
			refresh: async refreshToken => {
				asked.push(refreshToken);
				await github.refresh(refreshToken);
				// GitHub spent it; the connection dropped before its answer came.
				throw new Error("socket hang up");
			},
		});
		let issued = await leaving.issue("U_test", github.grant("laptop"));
		now = new Date(now.getTime() + grant.accessExpiresIn * 1_000 - 60_000);
		// The token still serves; renewing it failed.
		expect((await leaving.resolve(issued.id))?.access.token).toBe("ghu_laptop");
		let taking = new Sessions(storage, true, clock, {
			persistence,
			refresh: async refreshToken => {
				asked.push(refreshToken);
				return github.refresh(refreshToken);
			},
		});
		expect(await taking.restoreSealed()).toBe(1);
		expect((await taking.resolve(issued.id))?.access.token).toBe("ghu_laptop");
		expect(asked).toEqual(["ghr_laptop"]);
	});

	it("keep what a revocation's refresh gave, sealed where it is owed, until it is revoked", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let github = new GitHubTokens();
		let asked: string[] = [];
		let revoked: string[] = [];
		let failing = true;
		let lease = (await storage.leases.acquire("writer", "only", 60_000))!;
		let sessions = new Sessions(storage, true, clock, {
			persistence,
			lease: () => lease,
			refresh: async refreshToken => {
				asked.push(refreshToken);
				return github.refresh(refreshToken);
			},
			revokeToken: async token => {
				if (failing) throw new GitHubError("GitHub didn't revoke the token", 502);
				revoked.push(token);
			},
		});
		let issued = await sessions.issue("U_test", github.grant("laptop"));
		let cookie = issued.cookie.split(";", 1)[0]!;
		let request = new Request(`${persistence.origin}/api/session`, { headers: { cookie } });
		let paused = spyOn(Bun, "sleep").mockImplementation(async () => {});
		let warned = spyOn(console, "warn").mockImplementation(() => {});
		try {
			// Its access token has run out as the browser signs out: revoked by a refresh, whose
			// revocation fails.
			now = new Date(now.getTime() + grant.accessExpiresIn * 1_000 + 60_000);
			expect(await sessions.revoke(request)).toBe(issued.id);
			await sessions.revocations();
			expect([asked, revoked]).toEqual([["ghr_laptop"], []]);
			// GitHub answers again: the grant the refresh gave is revoked, and nothing presented again.
			failing = false;
			now = new Date(now.getTime() + 2 * 60 * 60_000);
			expect(await sessions.revokeOwed()).toBe(1);
			expect([asked, revoked]).toEqual([["ghr_laptop"], ["ghu_rotated_1"]]);
			expect((await storage.revocationsOwed.count()).count).toBe(0);
		} finally {
			paused.mockRestore();
			warned.mockRestore();
		}
	});

	it("keep what a renewal got while the sign-in's live token was revoked as it ended, until that is revoked too", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let github = new GitHubTokens();
		let asked: string[] = [];
		let revoked: string[] = [];
		let failing = true;
		let reached = Promise.withResolvers<void>();
		let answer = Promise.withResolvers<void>();
		let lease = (await storage.leases.acquire("writer", "only", 60_000))!;
		let sessions = new Sessions(storage, true, clock, {
			persistence,
			lease: () => lease,
			refresh: async refreshToken => {
				asked.push(refreshToken);
				let given = await github.refresh(refreshToken);
				reached.resolve();
				await answer.promise;
				return given;
			},
			revokeToken: async token => {
				if (failing && token !== "ghu_laptop") {
					throw new GitHubError("GitHub didn't revoke the token", 502);
				}
				revoked.push(token);
			},
		});
		let issued = await sessions.issue("U_test", github.grant("laptop"));
		let cookie = issued.cookie.split(";", 1)[0]!;
		let request = new Request(`${persistence.origin}/api/session`, { headers: { cookie } });
		let paused = spyOn(Bun, "sleep").mockImplementation(async () => {});
		let warned = spyOn(console, "warn").mockImplementation(() => {});
		try {
			// Its access token is near its end and still serves: GitHub renews it, and the browser
			// signs out before the answer comes. The token it ended with is revoked at once.
			now = new Date(now.getTime() + grant.accessExpiresIn * 1_000 - 60_000);
			let renewing = sessions.resolve(issued.id).catch(() => undefined);
			await reached.promise;
			expect(await sessions.revoke(request)).toBe(issued.id);
			await sessions.revocations();
			expect(revoked).toEqual(["ghu_laptop"]);
			// Then the renewal's answer comes, and revoking what GitHub gave fails.
			answer.resolve();
			await renewing;
			await sessions.revocations();
			expect(revoked).toEqual(["ghu_laptop"]);
			// Still owed: once GitHub answers, what the renewal got is revoked, nothing presented again.
			failing = false;
			now = new Date(now.getTime() + 2 * 60 * 60_000);
			expect(await sessions.revokeOwed()).toBe(1);
			expect([asked, revoked]).toEqual([["ghr_laptop"], ["ghu_laptop", "ghu_rotated_1"]]);
			expect((await storage.revocationsOwed.count()).count).toBe(0);
		} finally {
			paused.mockRestore();
			warned.mockRestore();
		}
	});

	it("hold what a revocation's refresh gave while storage can't keep it and GitHub can't revoke it, until passes do both", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let github = new GitHubTokens();
		let asked: string[] = [];
		let revoked: string[] = [];
		let failing = true;
		let lease = (await storage.leases.acquire("writer", "only", 60_000))!;
		let sessions = new Sessions(storage, true, clock, {
			persistence,
			lease: () => lease,
			refresh: async refreshToken => {
				asked.push(refreshToken);
				return github.refresh(refreshToken);
			},
			revokeToken: async token => {
				if (failing) throw new GitHubError("GitHub didn't revoke the token", 502);
				revoked.push(token);
			},
		});
		let issued = await sessions.issue("U_test", github.grant("laptop"));
		let cookie = issued.cookie.split(";", 1)[0]!;
		let request = new Request(`${persistence.origin}/api/session`, { headers: { cookie } });
		let paused = spyOn(Bun, "sleep").mockImplementation(async () => {});
		let warned = spyOn(console, "warn").mockImplementation(() => {});
		let restage = storage.revocationsOwed.restage.bind(storage.revocationsOwed);
		let keeping = spyOn(storage.revocationsOwed, "restage").mockImplementation(async () => {
			throw new StorageError("unavailable", "PostgreSQL didn't answer");
		});
		try {
			// Revoked by a refresh as it ends with its access token run out: storage can't keep what
			// GitHub gave, and GitHub can't revoke it.
			now = new Date(now.getTime() + grant.accessExpiresIn * 1_000 + 60_000);
			expect(await sessions.revoke(request)).toBe(issued.id);
			await sessions.revocations();
			expect([asked, revoked]).toEqual([["ghr_laptop"], []]);
			// A pass while both still fail removes nothing.
			expect(await sessions.revokeOwed()).toBe(0);
			expect((await storage.revocationsOwed.count()).count).toBe(1);
			// Once they answer, the next pass keeps it, and the one after revokes it from there,
			// presenting nothing again.
			keeping.mockImplementation(restage);
			failing = false;
			now = new Date(now.getTime() + 2 * 60 * 60_000);
			expect(await sessions.revokeOwed()).toBe(0);
			expect(await sessions.revokeOwed()).toBe(1);
			expect([asked, revoked]).toEqual([["ghr_laptop"], ["ghu_rotated_1"]]);
			expect((await storage.revocationsOwed.count()).count).toBe(0);
		} finally {
			keeping.mockRestore();
			paused.mockRestore();
			warned.mockRestore();
		}
	});

	it("hold what a renewal got for a sign-in that ended meanwhile, which storage can't keep, before it lets go of the sign-in", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let github = new GitHubTokens();
		let asked: string[] = [];
		let revoked: string[] = [];
		let reached = Promise.withResolvers<void>();
		let answer = Promise.withResolvers<void>();
		let revoking = Promise.withResolvers<void>();
		let failing = true;
		let lease = (await storage.leases.acquire("writer", "only", 60_000))!;
		let sessions = new Sessions(storage, true, clock, {
			persistence,
			lease: () => lease,
			refresh: async refreshToken => {
				asked.push(refreshToken);
				let given = await github.refresh(refreshToken);
				reached.resolve();
				await answer.promise;
				return given;
			},
			revokeToken: async token => {
				await revoking.promise;
				if (failing) throw new GitHubError("GitHub didn't revoke the token", 502);
				revoked.push(token);
			},
		});
		let issued = await sessions.issue("U_test", github.grant("laptop"));
		let cookie = issued.cookie.split(";", 1)[0]!;
		let request = new Request(`${persistence.origin}/api/session`, { headers: { cookie } });
		let paused = spyOn(Bun, "sleep").mockImplementation(async () => {});
		let warned = spyOn(console, "warn").mockImplementation(() => {});
		let restage = storage.revocationsOwed.restage.bind(storage.revocationsOwed);
		let keeping = spyOn(storage.revocationsOwed, "restage").mockImplementation(async () => {
			throw new StorageError("unavailable", "PostgreSQL didn't answer");
		});
		try {
			// Its access token has run out: GitHub renews it, and the browser signs out before the
			// answer comes. Storage can't keep what GitHub gave, and revoking it waits on GitHub.
			now = new Date(now.getTime() + grant.accessExpiresIn * 1_000 + 60_000);
			let renewing = sessions.resolve(issued.id).catch(() => undefined);
			await reached.promise;
			expect(await sessions.revoke(request)).toBe(issued.id);
			answer.resolve();
			await renewing;
			// A pass meanwhile leaves the row to the renewal's revocation, under way.
			expect(await sessions.revokeOwed()).toBe(0);
			expect((await storage.revocationsOwed.count()).count).toBe(1);
			// That revocation fails; a pass while storage still fails removes nothing.
			revoking.resolve();
			await sessions.revocations();
			expect(await sessions.revokeOwed()).toBe(0);
			expect((await storage.revocationsOwed.count()).count).toBe(1);
			// Once both answer, the grant is kept, then revoked, presenting nothing again.
			keeping.mockImplementation(restage);
			failing = false;
			now = new Date(now.getTime() + 2 * 60 * 60_000);
			await sessions.revokeOwed();
			now = new Date(now.getTime() + 2 * 60 * 60_000);
			await sessions.revokeOwed();
			expect([asked, revoked]).toEqual([["ghr_laptop"], ["ghu_rotated_1"]]);
			expect((await storage.revocationsOwed.count()).count).toBe(0);
		} finally {
			keeping.mockRestore();
			paused.mockRestore();
			warned.mockRestore();
		}
	});

	it("revoke a grant held while storage couldn't keep it by its refresh token, once its access token has run out", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let github = new GitHubTokens();
		let asked: string[] = [];
		let revoked: string[] = [];
		let failing = true;
		let lease = (await storage.leases.acquire("writer", "only", 60_000))!;
		let sessions = new Sessions(storage, true, clock, {
			persistence,
			lease: () => lease,
			refresh: async refreshToken => {
				asked.push(refreshToken);
				return github.refresh(refreshToken);
			},
			revokeToken: async token => {
				if (failing) throw new GitHubError("GitHub didn't revoke the token", 502);
				revoked.push(token);
			},
		});
		let issued = await sessions.issue("U_test", github.grant("laptop"));
		let cookie = issued.cookie.split(";", 1)[0]!;
		let request = new Request(`${persistence.origin}/api/session`, { headers: { cookie } });
		let paused = spyOn(Bun, "sleep").mockImplementation(async () => {});
		let warned = spyOn(console, "warn").mockImplementation(() => {});
		let restage = storage.revocationsOwed.restage.bind(storage.revocationsOwed);
		let keeping = spyOn(storage.revocationsOwed, "restage").mockImplementation(async () => {
			throw new StorageError("unavailable", "PostgreSQL didn't answer");
		});
		try {
			// Revoked by a refresh as it ends: storage can't keep what GitHub gave, nor GitHub revoke it.
			now = new Date(now.getTime() + grant.accessExpiresIn * 1_000 + 60_000);
			expect(await sessions.revoke(request)).toBe(issued.id);
			await sessions.revocations();
			// GitHub answers again once that grant's access token has run out, while storage still
			// fails: revoking that token now would end nothing, so the grant is held, the row kept.
			failing = false;
			now = new Date(now.getTime() + grant.accessExpiresIn * 1_000 + 60_000);
			expect(await sessions.revokeOwed()).toBe(0);
			expect([asked, revoked]).toEqual([["ghr_laptop"], []]);
			expect((await storage.revocationsOwed.count()).count).toBe(1);
			// Storage answers: the grant is kept as it was given, then revoked by its refresh token.
			keeping.mockImplementation(restage);
			now = new Date(now.getTime() + 2 * 60 * 60_000);
			await sessions.revokeOwed();
			now = new Date(now.getTime() + 2 * 60 * 60_000);
			await sessions.revokeOwed();
			expect([asked, revoked]).toEqual([["ghr_laptop", "ghr_rotated_1"], ["ghu_rotated_2"]]);
			expect((await storage.revocationsOwed.count()).count).toBe(0);
		} finally {
			keeping.mockRestore();
			paused.mockRestore();
			warned.mockRestore();
		}
	});

	it("stay owed while GitHub answers a revocation 422 and still knows the token, and go once GitHub revokes it", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let known = true;
		let deleting = 422;
		let client = new GitHubClient({
			fetch: (async (_: string | URL | Request, init?: RequestInit) => {
				// Validation failed, or the endpoint has been spammed: nothing said of the token.
				if (init?.method === "DELETE") return new Response(null, { status: deleting });
				return known
					? Response.json({ token: "ghu_laptop", user: { login: "mona" } })
					: new Response(null, { status: 404 });
			}) as typeof fetch,
			endpoints: { api: "https://api.github.test" },
		});
		let lease = (await storage.leases.acquire("writer", "only", 60_000))!;
		let sessions = new Sessions(storage, true, clock, {
			persistence,
			lease: () => lease,
			revokeToken: accessToken =>
				client.revokeToken({ clientId: "Iv1.client", clientSecret: "secret", accessToken }),
		});
		let issued = await sessions.issue("U_test", { ...grant, accessToken: "ghu_laptop" });
		let cookie = issued.cookie.split(";", 1)[0]!;
		let request = new Request(`${persistence.origin}/api/session`, { headers: { cookie } });
		let paused = spyOn(Bun, "sleep").mockImplementation(async () => {});
		let warned = spyOn(console, "warn").mockImplementation(() => {});
		try {
			expect(await sessions.revoke(request)).toBe(issued.id);
			await sessions.revocations();
			expect(await sessions.revokeOwed()).toBe(0);
			expect((await storage.revocationsOwed.count()).count).toBe(1);
			// GitHub revokes it: the next pass is done with it.
			deleting = 204;
			now = new Date(now.getTime() + 2 * 60 * 60_000);
			expect(await sessions.revokeOwed()).toBe(1);
			expect((await storage.revocationsOwed.count()).count).toBe(0);
		} finally {
			paused.mockRestore();
			warned.mockRestore();
		}
	});

	it("are revoked by the refresh token in the same pass where GitHub no longer knows an access token that ran out as it was revoked", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let github = new GitHubTokens();
		let asked: string[] = [];
		let revoked: string[] = [];
		let lease = (await storage.leases.acquire("writer", "only", 60_000))!;
		let sessions = new Sessions(storage, true, clock, {
			persistence,
			lease: () => lease,
			refresh: async refreshToken => {
				asked.push(refreshToken);
				return github.refresh(refreshToken);
			},
			revokeToken: async token => {
				// The token runs out as GitHub is asked: GitHub no longer knows it, though its grant's
				// refresh token still works.
				if (token === "ghu_laptop") {
					now = new Date(now.getTime() + 2 * 60_000);
					return "unknown";
				}
				revoked.push(token);
				return "revoked";
			},
		});
		let issued = await sessions.issue("U_test", github.grant("laptop"));
		let cookie = issued.cookie.split(";", 1)[0]!;
		let request = new Request(`${persistence.origin}/api/session`, { headers: { cookie } });
		// Signed out a minute before its access token runs out.
		now = new Date(now.getTime() + grant.accessExpiresIn * 1_000 - 60_000);
		expect(await sessions.revoke(request)).toBe(issued.id);
		await sessions.revocations();
		// GitHub not knowing it proves nothing: the same pass revokes it by its refresh token, and
		// what that gives is revoked.
		expect([asked, revoked]).toEqual([["ghr_laptop"], ["ghu_rotated_1"]]);
		expect((await storage.revocationsOwed.count()).count).toBe(0);
	});

	it("count a renewed grant's lifetime from when GitHub was asked, though its answer was read late", async () => {
		let storage = new MemoryStorage();
		let start = new Date("2026-08-13T12:00:00.000Z").getTime();
		let now = new Date(start);
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let github = new GitHubTokens();
		let asked: string[] = [];
		let revoked: string[] = [];
		let hours = (count: number) => count * 60 * 60_000;
		let minutes = (count: number) => count * 60_000;
		// When GitHub ends each access token it gave: eight hours after it gave it.
		let endsAt = new Map<string, number>([["ghu_laptop", start + hours(8)]]);
		let lease = (await storage.leases.acquire("writer", "only", 60_000))!;
		let sessions = new Sessions(storage, true, clock, {
			persistence,
			lease: () => lease,
			refresh: async refreshToken => {
				asked.push(refreshToken);
				let given = await github.refresh(refreshToken);
				endsAt.set(given.accessToken, now.getTime() + hours(8));
				// Its answer is read ten minutes later, as after a pause of the process.
				now = new Date(now.getTime() + minutes(10));
				return given;
			},
			revokeToken: async token => {
				if (now.getTime() >= endsAt.get(token)!) return "unknown";
				revoked.push(token);
				return "revoked";
			},
		});
		let issued = await sessions.issue("U_test", github.grant("laptop"));
		let cookie = issued.cookie.split(";", 1)[0]!;
		let request = new Request(`${persistence.origin}/api/session`, { headers: { cookie } });
		// Renewed four minutes before its token runs out.
		now = new Date(start + hours(8) - minutes(4));
		expect((await sessions.resolve(issued.id))?.access.token).toBe("ghu_rotated_1");
		// Signed out a minute after GitHub ended the renewed token, which its answer, read late,
		// would have put nine minutes ahead: it is revoked by its refresh token.
		now = new Date(start + hours(16) - minutes(3));
		expect(await sessions.revoke(request)).toBe(issued.id);
		await sessions.revocations();
		await sessions.revokeOwed();
		expect([asked, revoked]).toEqual([["ghr_laptop", "ghr_rotated_1"], ["ghu_rotated_2"]]);
		expect((await storage.revocationsOwed.count()).count).toBe(0);
	});

	it("keep what a revocation's refresh gets as its writer drains, though GitHub can't revoke it, for the next writer", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let github = new GitHubTokens();
		let asked: string[] = [];
		let revoked: string[] = [];
		let failing = true;
		let reached = Promise.withResolvers<void>();
		let answer = Promise.withResolvers<void>();
		let options = (lease: Lease) => ({
			persistence,
			lease: () => lease,
			refresh: async (refreshToken: string) => {
				asked.push(refreshToken);
				let given = await github.refresh(refreshToken);
				reached.resolve();
				await answer.promise;
				return given;
			},
			revokeToken: async (token: string) => {
				if (failing) throw new GitHubError("GitHub didn't revoke the token", 502);
				revoked.push(token);
			},
		});
		let held = (await storage.leases.acquire("writer", "leaving", 60_000))!;
		let leaving = new Sessions(storage, true, clock, options(held));
		let issued = await leaving.issue("U_test", github.grant("laptop"));
		let cookie = issued.cookie.split(";", 1)[0]!;
		let request = new Request(`${persistence.origin}/api/session`, { headers: { cookie } });
		let paused = spyOn(Bun, "sleep").mockImplementation(async () => {});
		let warned = spyOn(console, "warn").mockImplementation(() => {});
		try {
			// Signed out with its access token run out: revoked by a refresh, which GitHub answers as
			// the writer drains, while GitHub's revocation is down.
			now = new Date(now.getTime() + grant.accessExpiresIn * 1_000 + 60_000);
			expect(await leaving.revoke(request)).toBe(issued.id);
			await reached.promise;
			leaving.stopRefreshing();
			let settling = leaving.settled(5_000);
			setTimeout(() => answer.resolve(), 20);
			await settling;
			// The lease goes, and the next writer takes it once GitHub's revocation is back.
			await storage.leases.release(held);
			await leaving.revocations();
			failing = false;
			let next = new Sessions(
				storage,
				true,
				clock,
				options((await storage.leases.acquire("writer", "next", 60_000))!),
			);
			expect(await next.revokeOwed()).toBe(1);
			expect([asked, revoked]).toEqual([["ghr_laptop"], ["ghu_rotated_1"]]);
			expect((await storage.revocationsOwed.count()).count).toBe(0);
		} finally {
			paused.mockRestore();
			warned.mockRestore();
		}
	});

	it("keep what a renewal gets for a sign-in that ended meanwhile, though its writer lost the lease and GitHub can't revoke it", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let github = new GitHubTokens();
		let asked: string[] = [];
		let revoked: string[] = [];
		let failing = true;
		let reached = Promise.withResolvers<void>();
		let answer = Promise.withResolvers<void>();
		let options = (lease: Lease) => ({
			persistence,
			lease: () => lease,
			refresh: async (refreshToken: string) => {
				asked.push(refreshToken);
				let given = await github.refresh(refreshToken);
				reached.resolve();
				await answer.promise;
				return given;
			},
			revokeToken: async (token: string) => {
				if (failing) throw new GitHubError("GitHub didn't revoke the token", 502);
				revoked.push(token);
			},
		});
		let held = (await storage.leases.acquire("writer", "leaving", 60_000))!;
		let leaving = new Sessions(storage, true, clock, options(held));
		let issued = await leaving.issue("U_test", github.grant("laptop"));
		let cookie = issued.cookie.split(";", 1)[0]!;
		let request = new Request(`${persistence.origin}/api/session`, { headers: { cookie } });
		let paused = spyOn(Bun, "sleep").mockImplementation(async () => {});
		let warned = spyOn(console, "warn").mockImplementation(() => {});
		try {
			// GitHub renews its token near its end, and the browser signs out before the answer comes,
			// while GitHub's revocation is down.
			now = new Date(now.getTime() + grant.accessExpiresIn * 1_000 - 60_000);
			let renewing = leaving.resolve(issued.id).catch(() => undefined);
			await reached.promise;
			expect(await leaving.revoke(request)).toBe(issued.id);
			// The writer loses the lease before the answer comes, and another takes it.
			await storage.leases.release(held);
			let next = new Sessions(
				storage,
				true,
				clock,
				options((await storage.leases.acquire("writer", "next", 60_000))!),
			);
			answer.resolve();
			await renewing;
			await leaving.revocations();
			// GitHub's revocation is back: the next writer revokes what the renewal got.
			failing = false;
			now = new Date(now.getTime() + 60 * 60_000);
			expect(await next.revokeOwed()).toBe(1);
			expect([asked, revoked]).toEqual([["ghr_laptop"], ["ghu_rotated_1"]]);
			expect((await storage.revocationsOwed.count()).count).toBe(0);
		} finally {
			paused.mockRestore();
			warned.mockRestore();
		}
	});

	it("leave the grant a taken-over attempt reads late to that attempt, which revokes it itself and keeps it until it has", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let github = new GitHubTokens();
		let asked: string[] = [];
		let revoked: string[] = [];
		let failing = false;
		let reached = Promise.withResolvers<void>();
		let answer = Promise.withResolvers<void>();
		let options = (lease: Lease) => ({
			persistence,
			lease: () => lease,
			refresh: async (refreshToken: string) => {
				asked.push(refreshToken);
				let given = await github.refresh(refreshToken);
				if (refreshToken === "ghr_laptop" && asked.length === 1) {
					reached.resolve();
					await answer.promise;
				}
				return given;
			},
			revokeToken: async (token: string) => {
				if (failing) throw new GitHubError("GitHub didn't revoke the token", 502);
				revoked.push(token);
			},
		});
		let held = (await storage.leases.acquire("writer", "stalled", 60_000))!;
		let stalled = new Sessions(storage, true, clock, options(held));
		let issued = await stalled.issue("U_test", github.grant("laptop"));
		let cookie = issued.cookie.split(";", 1)[0]!;
		let request = new Request(`${persistence.origin}/api/session`, { headers: { cookie } });
		let paused = spyOn(Bun, "sleep").mockImplementation(async () => {});
		let warned = spyOn(console, "warn").mockImplementation(() => {});
		let told = spyOn(console, "info").mockImplementation(() => {});
		try {
			// Revoked by a refresh as it ends: GitHub spends the token, and its answer waits as the
			// process stalls, past its lease.
			now = new Date(now.getTime() + grant.accessExpiresIn * 1_000 + 60_000);
			expect(await stalled.revoke(request)).toBe(issued.id);
			await reached.promise;
			await storage.leases.release(held);
			let next = new Sessions(
				storage,
				true,
				clock,
				options((await storage.leases.acquire("writer", "next", 60_000))!),
			);
			// Two minutes on, nothing recorded that attempt's outcome: its claim is taken over, and
			// GitHub refuses the token it spent. That ends what is owed, and is told once.
			now = new Date(now.getTime() + 2 * 60_000 + 1_000);
			expect(await next.revokeOwed()).toBe(1);
			expect(asked).toEqual(["ghr_laptop", "ghr_laptop"]);
			expect((await storage.revocationsOwed.count()).count).toBe(0);
			let lines = told.mock.calls.map(call => String(call[0])).filter(line =>
				line.includes("took over the claim")
			);
			expect(lines).toHaveLength(1);
			expect(lines[0]).toContain(issued.id.slice(0, 8));
			expect(lines[0]).not.toContain("ghr_");
			// The stalled attempt reads GitHub's answer while GitHub's revocation is down: it keeps
			// the grant it holds, and revokes it itself once GitHub answers.
			failing = true;
			answer.resolve();
			await stalled.revocations();
			expect(revoked).toEqual([]);
			failing = false;
			await stalled.revokeOwed();
			expect(revoked).toEqual(["ghu_rotated_1"]);
		} finally {
			paused.mockRestore();
			warned.mockRestore();
			told.mockRestore();
		}
	});

	it("present the refresh token of a grant a taken-over attempt holds alone once, and never again where GitHub's answer to it was lost", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let github = new GitHubTokens();
		let asked: string[] = [];
		let revoked: string[] = [];
		let revoking: "up" | "down" | "unknown" = "up";
		let reached = Promise.withResolvers<void>();
		let answer = Promise.withResolvers<void>();
		let options = (lease: Lease) => ({
			persistence,
			lease: () => lease,
			refresh: async (refreshToken: string) => {
				asked.push(refreshToken);
				let given = await github.refresh(refreshToken);
				if (refreshToken === "ghr_laptop" && asked.length === 1) {
					reached.resolve();
					await answer.promise;
				}
				// GitHub spends the held grant's refresh token, and its answer never comes back.
				if (refreshToken === "ghr_rotated_1") throw new GitHubError("GitHub OAuth is unavailable");
				return given;
			},
			revokeToken: async (token: string) => {
				if (revoking === "down") throw new GitHubError("GitHub didn't revoke the token", 502);
				if (revoking === "unknown") return "unknown" as const;
				revoked.push(token);
			},
		});
		let held = (await storage.leases.acquire("writer", "stalled", 60_000))!;
		let stalled = new Sessions(storage, true, clock, options(held));
		let issued = await stalled.issue("U_test", github.grant("laptop"));
		let cookie = issued.cookie.split(";", 1)[0]!;
		let request = new Request(`${persistence.origin}/api/session`, { headers: { cookie } });
		let paused = spyOn(Bun, "sleep").mockImplementation(async () => {});
		let warned = spyOn(console, "warn").mockImplementation(() => {});
		let told = spyOn(console, "info").mockImplementation(() => {});
		try {
			// Revoked by a refresh as it ends; its answer waits as the process stalls past its lease,
			// and the next writer takes the claim over and ends what is owed.
			now = new Date(now.getTime() + grant.accessExpiresIn * 1_000 + 60_000);
			expect(await stalled.revoke(request)).toBe(issued.id);
			await reached.promise;
			await storage.leases.release(held);
			let next = new Sessions(
				storage,
				true,
				clock,
				options((await storage.leases.acquire("writer", "next", 60_000))!),
			);
			now = new Date(now.getTime() + 2 * 60_000 + 1_000);
			expect(await next.revokeOwed()).toBe(1);
			// The stalled attempt reads GitHub's answer while GitHub's revocation is down: it holds
			// that grant alone, and its access token runs out before GitHub revokes it.
			revoking = "down";
			answer.resolve();
			await stalled.revocations();
			await stalled.revokeOwed();
			expect(revoked).toEqual([]);
			now = new Date(now.getTime() + grant.accessExpiresIn * 1_000 + 60_000);
			revoking = "unknown";
			// Its refresh token is presented once, and GitHub's answer is lost: whatever GitHub gave
			// for it is left to run out, and the token isn't presented again, at this pass or any.
			warned.mockClear();
			await stalled.revokeOwed();
			await stalled.revokeOwed();
			expect(asked.filter(token => token === "ghr_rotated_1")).toHaveLength(1);
			let lines = warned.mock.calls.map(call => call.map(String).join(" ")).filter(line =>
				line.includes("isn't presented again")
			);
			expect(lines).toHaveLength(1);
			expect(lines[0]).toContain(issued.id.slice(0, 8));
			expect(lines[0]).not.toContain("ghr_");
		} finally {
			paused.mockRestore();
			warned.mockRestore();
			told.mockRestore();
		}
	});

	it("keep what a renewal got for a sign-in that ended as its answer was stored, though the renewal's own seal went to that write", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let github = new GitHubTokens();
		let lease = (await storage.leases.acquire("writer", "only", 60_000))!;
		let { key } = heldKeys();
		let sessions = new Sessions(storage, true, clock, {
			persistence: { ...persistence, vault: { key, seal: "key-vault" as const } },
			lease: () => lease,
			refresh: async refreshToken => github.refresh(refreshToken),
			revokeToken: async () => {
				throw new GitHubError("GitHub didn't revoke the token", 502);
			},
		});
		let issued = await sessions.issue("U_test", github.grant("laptop"));
		// The sign-in ends just as the renewal stores GitHub's answer, sealed with the seal the renewal
		// made ready: storing it finds nothing to store it in.
		let rotate = storage.sessions.rotate.bind(storage.sessions);
		let rotating = spyOn(storage.sessions, "rotate").mockImplementation(async (...args) => {
			await storage.sessions.delete(issued.id, lease, now);
			return rotate(...args);
		});
		let paused = spyOn(Bun, "sleep").mockImplementation(async () => {});
		let warned = spyOn(console, "warn").mockImplementation(() => {});
		try {
			now = new Date(now.getTime() + grant.accessExpiresIn * 1_000 - 60_000);
			await sessions.resolve(issued.id).catch(() => undefined);
			await sessions.revocations();
			// What GitHub gave is kept where its revocation is owed, its claim cleared.
			let [owed] = await storage.revocationsOwed.due(clock(), 10);
			expect(owed?.credentials.revision).toBe(2);
			expect(owed?.presented).toBeUndefined();
		} finally {
			rotating.mockRestore();
			paused.mockRestore();
			warned.mockRestore();
		}
	});

	it("act on no owed revocation as a pass read it, once a grant was kept in its place since", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let github = new GitHubTokens();
		let asked: string[] = [];
		let revoked: string[] = [];
		let failing = true;
		let lease = (await storage.leases.acquire("writer", "only", 60_000))!;
		let sessions = new Sessions(storage, true, clock, {
			persistence,
			lease: () => lease,
			refresh: async refreshToken => {
				asked.push(refreshToken);
				return github.refresh(refreshToken);
			},
			revokeToken: async token => {
				if (failing) throw new GitHubError("GitHub didn't revoke the token", 502);
				revoked.push(token);
			},
		});
		let issued = await sessions.issue("U_test", github.grant("laptop"));
		let cookie = issued.cookie.split(";", 1)[0]!;
		let request = new Request(`${persistence.origin}/api/session`, { headers: { cookie } });
		let paused = spyOn(Bun, "sleep").mockImplementation(async () => {});
		let warned = spyOn(console, "warn").mockImplementation(() => {});
		try {
			// Revoked by a refresh as it ends with its access token run out: what GitHub gave is kept
			// in place of what was owed, and revoking it fails.
			let before = (await storage.sessions.get(issued.id, now))!.credentials!;
			now = new Date(now.getTime() + grant.accessExpiresIn * 1_000 + 60_000);
			expect(await sessions.revoke(request)).toBe(issued.id);
			await sessions.revocations();
			expect([asked, revoked]).toEqual([["ghr_laptop"], []]);
			let [owed] = await storage.revocationsOwed.due(clock(), 10);
			expect(owed?.credentials.revision).toBe(before.revision + 1);
			// A pass works through a page read before then: the sign-in as it ended. It presents
			// nothing again and removes nothing.
			let { presented: _, ...kept } = owed!;
			let reading = spyOn(storage.revocationsOwed, "due").mockImplementation(async () => [
				{ ...kept, credentials: before },
			]);
			failing = false;
			expect(await sessions.revokeOwed()).toBe(0);
			expect([asked, revoked]).toEqual([["ghr_laptop"], []]);
			expect((await storage.revocationsOwed.count()).count).toBe(1);
			// A pass that reads it again revokes what the refresh gave.
			reading.mockRestore();
			now = new Date(now.getTime() + 2 * 60 * 60_000);
			expect(await sessions.revokeOwed()).toBe(1);
			expect([asked, revoked]).toEqual([["ghr_laptop"], ["ghu_rotated_1"]]);
			expect((await storage.revocationsOwed.count()).count).toBe(0);
		} finally {
			paused.mockRestore();
			warned.mockRestore();
		}
	});

	it("keep what a renewal got for a sign-in that ended meanwhile, where it is owed, until it is revoked", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		let clock = () => now;
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let github = new GitHubTokens();
		let asked: string[] = [];
		let revoked: string[] = [];
		let failing = true;
		let reached = Promise.withResolvers<void>();
		let answer = Promise.withResolvers<void>();
		let lease = (await storage.leases.acquire("writer", "only", 60_000))!;
		let sessions = new Sessions(storage, true, clock, {
			persistence,
			lease: () => lease,
			refresh: async refreshToken => {
				asked.push(refreshToken);
				let given = await github.refresh(refreshToken);
				reached.resolve();
				await answer.promise;
				return given;
			},
			revokeToken: async token => {
				if (failing) throw new GitHubError("GitHub didn't revoke the token", 502);
				revoked.push(token);
			},
		});
		let issued = await sessions.issue("U_test", github.grant("laptop"));
		let cookie = issued.cookie.split(";", 1)[0]!;
		let request = new Request(`${persistence.origin}/api/session`, { headers: { cookie } });
		let paused = spyOn(Bun, "sleep").mockImplementation(async () => {});
		let warned = spyOn(console, "warn").mockImplementation(() => {});
		try {
			// Its access token has run out: GitHub renews it, and the browser signs out before the
			// answer comes. Revoking what GitHub gave then fails.
			now = new Date(now.getTime() + grant.accessExpiresIn * 1_000 + 60_000);
			let renewing = sessions.resolve(issued.id).catch(() => undefined);
			await reached.promise;
			expect(await sessions.revoke(request)).toBe(issued.id);
			answer.resolve();
			await renewing;
			await sessions.revocations();
			expect([asked, revoked]).toEqual([["ghr_laptop"], []]);
			// GitHub answers again: what the renewal got is revoked, and nothing presented again.
			failing = false;
			now = new Date(now.getTime() + 2 * 60 * 60_000);
			expect(await sessions.revokeOwed()).toBe(1);
			expect([asked, revoked]).toEqual([["ghr_laptop"], ["ghu_rotated_1"]]);
			expect((await storage.revocationsOwed.count()).count).toBe(0);
		} finally {
			paused.mockRestore();
			warned.mockRestore();
		}
	});
});
