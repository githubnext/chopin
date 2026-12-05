import { describe, expect, it } from "bun:test";

import { GitHubError, GitHubTokenError } from "../github/client";
import { MemoryStorage } from "../storage/memory/adapter";
import { OAuthAttempts, Sessions } from "./session";

import type { GitHubTokenGrant } from "../github/client";

function pair(cookie: string): string {
	return cookie.split(";", 1)[0]!;
}

function request(cookie: string): Request {
	return new Request("https://chopin.test/api/session", { headers: { cookie } });
}

async function stored(storage: MemoryStorage, id: string, now: Date) {
	let value = await storage.sessions.get(id, now);
	if (!value) throw new Error("test session was not stored");
	return value;
}

function grant(accessToken: string, refreshToken = "ghr_refresh"): GitHubTokenGrant {
	return {
		accessToken,
		accessExpiresIn: 28_800,
		refreshToken,
		refreshExpiresIn: 15_897_600,
	};
}

describe("hosted login sessions", () => {
	it("finds the most recent live process-local session for only the requested user", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		for (let id of ["U_first", "U_second"]) {
			await storage.users.put({ id, login: id, avatarUrl: "", now });
		}
		let sessions = new Sessions(storage, false, () => now);
		let first = await sessions.issue("U_first", grant("first-token"));
		now = new Date(now.getTime() + 1_000);
		let second = await sessions.issue("U_first", grant("newer-token"));
		await sessions.issue("U_second", grant("other-user-token"));
		expect((await sessions.forUser("U_first"))?.session.id).toBe(second.id);
		expect(await sessions.forUser("U_unknown")).toBeUndefined();
		expect(await new Sessions(storage, false, () => now).forUser("U_first")).toBeUndefined();
		await sessions.revoke(request(pair(second.cookie)));
		expect((await sessions.forUser("U_first"))?.session.id).toBe(first.id);
		now = new Date(first.expiresAt);
		expect(await sessions.forUser("U_first")).toBeUndefined();
	});

	it("counts a person signed in only while a login of theirs is live and one of its GitHub tokens is still usable", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		await storage.users.put({ id: "U_test", login: "octocat", avatarUrl: "", now });
		let sessions = new Sessions(storage, false, () => now);
		await sessions.issue("U_test", {
			accessToken: "ghu_short",
			accessExpiresIn: 60,
			refreshToken: "ghr_short",
			refreshExpiresIn: 120,
		});
		expect(sessions.signedIn("U_test")).toBe(true);
		expect(sessions.signedIn("U_other")).toBe(false);
		// Its access token has expired, and its refresh token renews it.
		now = new Date(now.getTime() + 90_000);
		expect(sessions.signedIn("U_test")).toBe(true);
		// Both have: nothing it holds reaches GitHub, though the login itself hasn't expired.
		now = new Date(now.getTime() + 60_000);
		expect(sessions.signedIn("U_test")).toBe(false);
		// A token GitHub gave with no expiry never runs out by the clock.
		await storage.users.put({ id: "U_lasting", login: "lasting", avatarUrl: "", now });
		await sessions.issue("U_lasting", {
			accessToken: "gho_lasting",
			accessExpiresIn: undefined as unknown as number,
			refreshToken: "ghr_lasting",
			refreshExpiresIn: undefined as unknown as number,
		});
		now = new Date(now.getTime() + 20 * 24 * 60 * 60_000);
		expect(sessions.signedIn("U_lasting")).toBe(true);
	});

	it("stores only registry metadata while credentials remain process-local", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		await storage.users.put({
			id: "U_test",
			login: "octocat",
			avatarUrl: "https://avatars.test/octocat",
			now,
		});
		let sessions = new Sessions(storage, true, () => now);
		let issued = await sessions.issue("U_test", grant("ghu_plaintext_secret"));
		let record = await stored(storage, issued.id, now);

		expect(issued.cookie).toContain("__Host-chopin_session=");
		expect(issued.cookie).toContain("HttpOnly");
		expect(issued.cookie).toContain("SameSite=Lax");
		expect(issued.cookie).toContain("Secure");
		expect(record).toEqual({
			id: issued.id,
			userId: "U_test",
			expiresAt: issued.expiresAt,
			createdAt: now,
		});

		let authenticated = await sessions.authenticate(request(pair(issued.cookie)));
		expect(authenticated?.user.login).toBe("octocat");
		expect(authenticated?.access.token).toBe("ghu_plaintext_secret");
		expect(authenticated?.access.revision).toBe(1);
		expect(authenticated?.session.id).toBe(issued.id);
		expect((await sessions.resolve(issued.id))?.access.token).toBe("ghu_plaintext_secret");

		let restarted = new Sessions(storage, true, () => now);
		expect(await restarted.authenticate(request(pair(issued.cookie)))).toBeUndefined();
		expect(await restarted.resolve(issued.id)).toBeUndefined();
	});

	it("rejects the wrong secret and duplicate cookies", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let sessions = new Sessions(storage, false, () => now);
		let issued = await sessions.issue("U_test", grant("ghu_secret"));
		let cookie = pair(issued.cookie);
		let id = cookie.slice(cookie.indexOf("=") + 1).split(".")[0]!;
		let wrong = `${sessions.cookieName}=${id}.${Buffer.alloc(32, 9).toString("base64url")}`;

		expect(await sessions.authenticate(request(wrong))).toBeUndefined();
		expect(await sessions.authenticate(request(`${cookie}; ${cookie}`))).toBeUndefined();
	});

	it("expires absolutely and revokes only a correctly authenticated cookie", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let sessions = new Sessions(storage, false, () => now);
		let issued = await sessions.issue("U_test", grant("ghu_secret"));
		let cookie = pair(issued.cookie);

		await sessions.revoke(request(`${sessions.cookieName}=wrong`));
		expect(await sessions.authenticate(request(cookie))).toBeDefined();
		await sessions.revoke(request(cookie));
		expect(await sessions.authenticate(request(cookie))).toBeUndefined();

		let replacement = await sessions.issue("U_test", grant("ghu_secret"));
		now = new Date(replacement.expiresAt);
		expect(await sessions.authenticate(request(pair(replacement.cookie)))).toBeUndefined();
		expect(sessions.clearCookie()).toContain("Max-Age=0");
	});

	it("does not use an authenticated snapshot after logout", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let sessions = new Sessions(storage, false, () => now);
		let issued = await sessions.issue("U_test", grant("ghu_secret"));
		let cookie = request(pair(issued.cookie));
		let authenticated = (await sessions.authenticate(cookie))!;
		await sessions.revoke(cookie);
		let calls = 0;

		await expect(sessions.use(authenticated, async () => {
			calls++;
		})).rejects.toMatchObject({ status: 401 });
		expect(calls).toBe(0);
	});

	it("retries a failed token-free registry deletion during cleanup", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let originalDelete = storage.sessions.delete;
		let fail = true;
		storage.sessions.delete = async id => {
			if (fail) {
				fail = false;
				throw new Error("temporary storage failure");
			}
			return originalDelete(id);
		};
		let sessions = new Sessions(storage, false, () => now);
		let issued = await sessions.issue("U_test", grant("ghu_secret"));

		await expect(sessions.revoke(request(pair(issued.cookie)))).rejects.toThrow(
			"temporary storage failure",
		);
		expect(await storage.sessions.get(issued.id, now)).toBeDefined();
		expect(await sessions.cleanupExpired()).toBe(0);
		expect(await storage.sessions.get(issued.id, now)).toBeUndefined();
	});

	it("serializes refreshes and rotates the process-local credential", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let refreshes = 0;
		let sessions = new Sessions(storage, false, () => now, {
			refresh: async token => {
				refreshes++;
				expect(token).toBe("ghr_first");
				await Bun.sleep(10);
				return grant("ghu_second", "ghr_second");
			},
		});
		let issued = await sessions.issue("U_test", {
			...grant("ghu_first", "ghr_first"),
			accessExpiresIn: 60,
		});
		let cookie = request(pair(issued.cookie));

		let [first, second] = await Promise.all([
			sessions.authenticate(cookie),
			sessions.authenticate(cookie),
		]);
		expect(refreshes).toBe(1);
		expect(first?.access).toMatchObject({ token: "ghu_second", revision: 2 });
		expect(second?.access).toMatchObject({ token: "ghu_second", revision: 2 });
		expect(await stored(storage, issued.id, now)).toMatchObject({
			id: issued.id,
			userId: "U_test",
		});
	});

	it("asks GitHub for no refresh once told to stop, and still serves a login whose access token has not expired", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let refreshes = 0;
		let sessions = new Sessions(storage, false, () => now, {
			refresh: async () => {
				refreshes++;
				return grant("ghu_second", "ghr_second");
			},
		});
		// Inside the window before expiry in which a refresh would normally run.
		let issued = await sessions.issue("U_test", {
			...grant("ghu_first", "ghr_first"),
			accessExpiresIn: 30,
		});
		sessions.stopRefreshing();
		let authenticated = await sessions.authenticate(request(pair(issued.cookie)));
		expect(refreshes).toBe(0);
		expect(authenticated?.access).toMatchObject({ token: "ghu_first", revision: 1 });
	});

	it("does not resurrect a session logged out during refresh", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let started = Promise.withResolvers<void>();
		let release = Promise.withResolvers<void>();
		let sessions = new Sessions(storage, false, () => now, {
			refresh: async () => {
				started.resolve();
				await release.promise;
				return grant("ghu_second", "ghr_second");
			},
		});
		let issued = await sessions.issue("U_test", {
			...grant("ghu_first", "ghr_first"),
			accessExpiresIn: 60,
		});
		let authenticated = sessions.authenticate(request(pair(issued.cookie)));
		await started.promise;
		expect(await sessions.inspect(issued.id)).toBeUndefined();
		await sessions.revoke(request(pair(issued.cookie)));
		release.resolve();

		expect(await authenticated).toBeUndefined();
		expect(await storage.sessions.get(issued.id, now)).toBeUndefined();
	});

	it("retries one rejected API token with a rotated credential", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let sessions = new Sessions(storage, false, () => now, {
			refresh: async () => grant("ghu_second", "ghr_second"),
		});
		let issued = await sessions.issue("U_test", grant("ghu_first", "ghr_first"));
		let authenticated = (await sessions.authenticate(request(pair(issued.cookie))))!;
		let attempted: string[] = [];

		let result = await sessions.use(authenticated, token => {
			attempted.push(token);
			if (token === "ghu_first") throw new GitHubError("rejected", 401);
			return Promise.resolve("accepted");
		});
		expect(result.value).toBe("accepted");
		expect(result.authenticated.access.revision).toBe(2);
		expect(attempted).toEqual(["ghu_first", "ghu_second"]);
		expect((await sessions.use(authenticated, token => Promise.resolve(token))).value)
			.toBe("ghu_second");
	});

	it("does not revoke a newer credential after a stale second 401", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let revision = 1;
		let sessions = new Sessions(storage, false, () => now, {
			refresh: async () => {
				revision++;
				return grant(`ghu_${revision}`, `ghr_${revision}`);
			},
		});
		let issued = await sessions.issue("U_test", grant("ghu_1", "ghr_1"));
		let first = (await sessions.resolve(issued.id))!;
		let secondAttempt = Promise.withResolvers<void>();
		let release = Promise.withResolvers<void>();
		let stale = sessions.use(first, async token => {
			if (token === "ghu_1") throw new GitHubError("rejected", 401);
			secondAttempt.resolve();
			await release.promise;
			throw new GitHubError("stale rejection", 401);
		});
		await secondAttempt.promise;

		let second = (await sessions.resolve(issued.id))!;
		let current = await sessions.use(second, token => {
			if (token === "ghu_2") throw new GitHubError("rejected", 401);
			return Promise.resolve(token);
		});
		expect(current.value).toBe("ghu_3");
		release.resolve();
		await expect(stale).rejects.toMatchObject({ status: 503 });
		expect((await sessions.resolve(issued.id))?.access).toMatchObject({
			token: "ghu_3",
			revision: 3,
		});
	});

	it("retains transiently failed credentials but deletes a rejected refresh token", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let terminal = false;
		let sessions = new Sessions(storage, false, () => now, {
			refresh: async () => {
				throw terminal
					? new GitHubTokenError("bad refresh", 401, true)
					: new GitHubTokenError("unavailable");
			},
		});
		let issued = await sessions.issue("U_test", {
			...grant("ghu_first", "ghr_first"),
			accessExpiresIn: 1,
		});
		now = new Date(now.getTime() + 2_000);
		await expect(sessions.authenticate(request(pair(issued.cookie)))).rejects.toThrow(
			"unavailable",
		);
		expect(await storage.sessions.get(issued.id, now)).toBeDefined();

		terminal = true;
		expect(await sessions.authenticate(request(pair(issued.cookie)))).toBeUndefined();
		expect(await storage.sessions.get(issued.id, now)).toBeUndefined();
	});

	it("revokes a session that no longer passes external admission", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let allowed = true;
		let revoked: string[] = [];
		let sessions = new Sessions(storage, false, () => now, {
			authorize: async (user, token) => {
				expect(user.id).toBe("U_test");
				expect(token).toBe("ghu_secret");
				return allowed;
			},
			onRevoked: async id => {
				revoked.push(id);
			},
		});
		let issued = await sessions.issue("U_test", grant("ghu_secret"));
		let cookie = request(pair(issued.cookie));
		expect(await sessions.authenticate(cookie)).toBeDefined();

		allowed = false;
		expect(await sessions.authenticate(cookie)).toBeUndefined();
		expect(await storage.sessions.get(issued.id, now)).toBeUndefined();
		expect(revoked).toEqual([issued.id]);
	});

	it("records GitHub refusing a person's authorization until they sign in again, and says why each login ended", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let refusing = { token: false, refresh: false };
		let allowed = true;
		let ended: unknown[] = [];
		let sessions = new Sessions(storage, false, () => now, {
			refresh: async () => {
				if (refusing.refresh) {
					throw new GitHubTokenError("GitHub rejected the token refresh", 401, true);
				}
				return grant("ghu_refreshed", "ghr_refreshed");
			},
			authorize: async () => {
				if (refusing.token) throw new GitHubError("Bad credentials", 401);
				return allowed;
			},
			onRevoked: async (id, end) => void ended.push({ id, ...end }),
		});

		// GitHub answers the token with 401, and ends its refresh token: the person revoked the App.
		let refused = await sessions.issue("U_test", grant("ghu_first"));
		refusing = { token: true, refresh: true };
		expect(await sessions.forUser("U_test")).toBeUndefined();
		expect(await storage.githubRefusals.refusedAt("U_test")).toEqual(now);

		// Signing in again is GitHub authorizing them anew. A token refreshed fine that GitHub still
		// answers with 401 is refused all the same.
		refusing = { token: false, refresh: false };
		let again = await sessions.issue("U_test", grant("ghu_second"));
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		let calls = 0;
		await expect(sessions.use((await sessions.forUser("U_test"))!, async () => {
			calls++;
			throw new GitHubError("Bad credentials", 401);
		})).rejects.toMatchObject({ status: 401 });
		expect(calls).toBe(2);
		expect(await storage.githubRefusals.refusedAt("U_test")).toEqual(now);

		// Losing admission, or signing out, isn't GitHub refusing anything.
		let denied = await sessions.issue("U_test", grant("ghu_third"));
		allowed = false;
		expect(await sessions.forUser("U_test")).toBeUndefined();
		allowed = true;
		let signedOut = await sessions.issue("U_test", grant("ghu_fourth"));
		await sessions.end(signedOut.id);
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();

		expect(ended).toEqual([
			{ id: refused.id, userId: "U_test", because: "refused" },
			{ id: again.id, userId: "U_test", because: "refused" },
			{ id: denied.id, userId: "U_test", because: "not-admitted" },
			{ id: signedOut.id, userId: "U_test" },
		]);
	});

	it("ends, for a revocation GitHub reported, only the browser sign-ins that began by its time", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let ended: unknown[] = [];
		let checked: string[] = [];
		let sessions = new Sessions(storage, false, () => now, {
			onRevoked: async (id, end) => void ended.push({ id, ...end }),
			checkToken: async token => {
				checked.push(token);
				return token === "ghu_after";
			},
		});
		let before = await sessions.issue("U_test", grant("ghu_before"));
		let machine = await sessions.delegate("U_test", async () => ({
			token: "ghu_machine",
			expiresAt: new Date(now.getTime() + 3_600_000),
		}));
		expect((await sessions.authorization("U_test")).stands).toBe(false);
		let revokedAt = now;
		now = new Date("2026-08-13T12:01:00.000Z");
		let after = await sessions.issue("U_test", grant("ghu_after"));
		// GitHub takes the newer one: whatever revoked the older one, the person authorized again.
		expect((await sessions.authorization("U_test")).stands).toBe(true);
		expect(checked).not.toContain("ghu_machine");

		let standing = new Date("2026-08-13T12:02:00.000Z");
		await sessions.revokedAtGitHub("U_test", revokedAt, standing);
		// What was minted on their word by the time the refusal was found standing ends with it.
		expect(ended).toEqual([
			{ id: before.id, userId: "U_test", because: "refused", before: standing },
		]);
		expect(sessions.isLive(after.id)).toBe(true);
		expect(sessions.isLive(machine)).toBe(true);
		// The refusal the caller recorded isn't recorded again.
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
	});

	it("ends, for a revocation GitHub reported, a sign-in refreshed while another of theirs ended", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let held = Promise.withResolvers<void>();
		let ended: string[] = [];
		let sessions = new Sessions(storage, false, () => now, {
			refresh: async () => grant("ghu_refreshed", "ghr_refreshed"),
			onRevoked: async id => {
				ended.push(id);
				await held.promise;
			},
		});
		let first = await sessions.issue("U_test", grant("ghu_first"));
		let second = await sessions.issue("U_test", grant("ghu_second"));
		let revoking = sessions.revokedAtGitHub("U_test", now, now);
		while (!ended.length) await Bun.sleep(1);
		// The other sign-in's token is refreshed while the first one's end is under way.
		let other = ended[0] === first.id ? second : first;
		let refreshed = await sessions.use((await sessions.resolve(other.id))!, async token => {
			if (token !== "ghu_refreshed") throw new GitHubError("Bad credentials", 401);
			return token;
		});
		expect(refreshed.value).toBe("ghu_refreshed");
		held.resolve();
		await revoking;
		expect(ended.toSorted()).toEqual([first.id, second.id].toSorted());
		expect(sessions.signedIn("U_test")).toBe(false);
	});

	it("never takes a sign-in GitHub refused after the person signed in again for GitHub refusing them now", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let refused = new Set<string>();
		let ended: unknown[] = [];
		/** A Chopin process: two serve the same people while one hands over to the other. */
		let process = (name: string) =>
			new Sessions(storage, false, () => now, {
				refresh: async () => {
					throw new GitHubTokenError("GitHub rejected the token refresh", 401, true);
				},
				authorize: async (_user, token) => {
					if (refused.has(token)) throw new GitHubError("Bad credentials", 401);
					return true;
				},
				checkToken: async token => !refused.has(token),
				onRevoked: async (id, end) => void ended.push({ process: name, id, ...end }),
			});
		let first = process("first");
		let second = process("second");
		// Signed in on a laptop, whose tab the second process serves, then on a desktop; both were
		// checked since. Then the App was revoked on GitHub.
		let laptop = await second.issue("U_test", grant("ghu_laptop"));
		now = new Date(now.getTime() + 60_000);
		let desktop = await first.issue("U_test", grant("ghu_desktop"));
		let phone = await first.issue("U_test", grant("ghu_phone"));
		now = new Date(now.getTime() + 60_000);
		expect(await second.authenticate(request(pair(laptop.cookie)))).toBeDefined();
		refused.add("ghu_laptop").add("ghu_desktop").add("ghu_phone");

		// The desktop is refused: recorded, and the phone's sign-in here, the same authorization, ends.
		now = new Date(now.getTime() + 60_000);
		expect(await first.authenticate(request(pair(desktop.cookie)))).toBeUndefined();
		expect(await storage.githubRefusals.refusedAt("U_test")).toEqual(now);
		expect(await first.authenticate(request(pair(phone.cookie)))).toBeUndefined();

		// Signed in again on the desktop; the laptop's tab, left open, is refused only now.
		now = new Date(now.getTime() + 60_000);
		let again = await first.issue("U_test", grant("ghu_again"));
		now = new Date(now.getTime() + 60_000);
		expect(await second.authenticate(request(pair(laptop.cookie)))).toBeUndefined();
		expect(await storage.githubRefusals.refusedAt("U_test")).toBeUndefined();
		expect(await first.authenticate(request(pair(again.cookie)))).toBeDefined();
		expect(ended).toEqual([
			{ process: "first", id: desktop.id, userId: "U_test", because: "refused" },
			{ process: "first", id: phone.id, userId: "U_test" },
			{ process: "second", id: laptop.id, userId: "U_test" },
		]);
	});

	it("takes a sign-in refused after a newer one for GitHub refusing the person, when GitHub took it since", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let refused = new Set<string>();
		let first = new Sessions(storage, false, () => now, {
			authorize: async (_user, token) => {
				if (refused.has(token)) throw new GitHubError("Bad credentials", 401);
				return true;
			},
			refresh: async () => {
				throw new GitHubTokenError("GitHub rejected the token refresh", 401, true);
			},
		});
		let second = new Sessions(storage, false, () => now);
		let desktop = await first.issue("U_test", grant("ghu_desktop"));
		now = new Date(now.getTime() + 60_000);
		await second.issue("U_test", grant("ghu_laptop"));
		// The desktop, older than the laptop's sign-in, is used after it: GitHub took it then.
		now = new Date(now.getTime() + 60_000);
		expect(await first.authenticate(request(pair(desktop.cookie)))).toBeDefined();
		refused.add("ghu_desktop");
		now = new Date(now.getTime() + 60_000);
		expect(await first.authenticate(request(pair(desktop.cookie)))).toBeUndefined();
		expect(await storage.githubRefusals.refusedAt("U_test")).toEqual(now);
	});

	it("retains a session when external admission is temporarily unavailable", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let sessions = new Sessions(storage, false, () => now, {
			authorize: async () => {
				throw new GitHubError("membership unavailable", 503);
			},
		});
		let issued = await sessions.issue("U_test", grant("ghu_secret"));
		await expect(sessions.authenticate(request(pair(issued.cookie))))
			.rejects.toMatchObject({ status: 503 });
		expect(await storage.sessions.get(issued.id, now)).toBeDefined();
	});

	it("refreshes and retries a token rejected during external admission", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let attempts: string[] = [];
		let sessions = new Sessions(storage, false, () => now, {
			refresh: async () => grant("ghu_second", "ghr_second"),
			authorize: async (_user, token) => {
				attempts.push(token);
				if (token === "ghu_first") throw new GitHubError("expired", 401);
				return true;
			},
		});
		let issued = await sessions.issue("U_test", grant("ghu_first", "ghr_first"));
		let authenticated = await sessions.authenticate(request(pair(issued.cookie)));

		expect(authenticated?.access).toMatchObject({ token: "ghu_second", revision: 2 });
		expect(attempts).toEqual(["ghu_first", "ghu_second"]);
	});

	it("waits for an in-flight 401 rotation when resolving a non-expiring session and clears the lock before settling", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let refreshGate = Promise.withResolvers<GitHubTokenGrant>();
		let beforeSeen: Array<{ id: string; revision: number; tokenDuringHook: string | undefined }> =
			[];
		let sessions = new Sessions(storage, false, () => now, {
			beforeRefresh: async (id, revision) => {
				beforeSeen.push({ id, revision, tokenDuringHook: sessions.token(id, revision) });
			},
			refresh: () => refreshGate.promise,
		});
		let issued = await sessions.issue("U_test", grant("ghu_first", "ghr_first"));
		let initial = (await sessions.resolve(issued.id))!;

		let using = sessions.use(initial, async token => {
			if (token === "ghu_first") throw new GitHubError("rejected", 401);
			return token;
		});
		await Bun.sleep(0);
		expect(beforeSeen).toEqual([{ id: issued.id, revision: 1, tokenDuringHook: undefined }]);
		expect(sessions.token(issued.id, 1)).toBeUndefined();
		expect(await sessions.inspect(issued.id)).toBeUndefined();

		let resolvedDuringRefresh = false;
		let resolving = sessions.resolve(issued.id).then(value => {
			resolvedDuringRefresh = true;
			return value;
		});
		let tokenAfterAwait: string | undefined;
		let inspectAfterAwait: number | undefined;
		let waiting = sessions.awaitRefresh(issued.id).then(async () => {
			tokenAfterAwait = sessions.token(issued.id, 2);
			inspectAfterAwait = (await sessions.inspect(issued.id))?.access.revision;
		});
		await Bun.sleep(0);
		expect(resolvedDuringRefresh).toBe(false);

		refreshGate.resolve(grant("ghu_second", "ghr_second"));
		expect((await using).value).toBe("ghu_second");
		expect((await resolving)?.access).toMatchObject({ token: "ghu_second", revision: 2 });
		await waiting;
		expect(tokenAfterAwait).toBe("ghu_second");
		expect(inspectAfterAwait).toBe(2);
	});

	it("waits on awaitRefresh across delegated rotation before beforeRefresh fires, for both changed and unchanged tokens", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-08-13T12:00:00.000Z");
		await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
		let sourceGate:
			| ReturnType<typeof Promise.withResolvers<{ token: string; expiresAt: Date }>>
			| undefined;
		let beforeCount = 0;
		let sessions = new Sessions(storage, false, () => now, {
			beforeRefresh: async () => {
				beforeCount++;
			},
		});
		let id = await sessions.delegate("U_test", async rejected => {
			if (!rejected) {
				return { token: "ghu_delegated_1", expiresAt: new Date(now.getTime() + 3_600_000) };
			}
			sourceGate = Promise.withResolvers();
			return sourceGate.promise;
		});
		let initial = (await sessions.resolve(id))!;

		// First delegated rotation: source returns a new token after async I/O.
		let rotating = sessions.use(initial, async token => {
			if (token === "ghu_delegated_1") throw new GitHubError("rejected", 401);
			return token;
		});
		await Bun.sleep(0);
		expect(beforeCount).toBe(0);
		expect(sessions.token(id, 1)).toBeUndefined();
		let waited = sessions.awaitRefresh(id);
		sourceGate!.resolve({
			token: "ghu_delegated_2",
			expiresAt: new Date(now.getTime() + 3_600_000),
		});
		await waited;
		expect(beforeCount).toBe(1);
		expect(sessions.token(id, 2)).toBe("ghu_delegated_2");
		expect((await rotating).value).toBe("ghu_delegated_2");

		// Second delegated rotation: source returns the same token (no beforeRefresh).
		let second = (await sessions.resolve(id))!;
		let failedOnce = false;
		let sameAttempt = sessions.use(second, async token => {
			if (!failedOnce) {
				failedOnce = true;
				throw new GitHubError("rejected", 401);
			}
			return token;
		});
		await Bun.sleep(0);
		expect(sessions.token(id, 2)).toBeUndefined();
		let waitedSame = sessions.awaitRefresh(id);
		sourceGate!.resolve({
			token: "ghu_delegated_2",
			expiresAt: new Date(now.getTime() + 3_600_000),
		});
		await waitedSame;
		expect(beforeCount).toBe(1);
		expect(sessions.token(id, 2)).toBe("ghu_delegated_2");
		expect((await sameAttempt).value).toBe("ghu_delegated_2");
	});
});

describe("OAuth attempts", () => {
	it("carries state, PKCE, and an optional return path in a short-lived encrypted cookie", async () => {
		let now = new Date("2026-08-13T12:00:00.000Z");
		let attempts = new OAuthAttempts(new Uint8Array(32).fill(8), true, () => now);
		let returnPath = "/documents/octocat/score?view=plan#decision";
		let issued = await attempts.issue(returnPath);
		let recovered = await attempts.read(request(pair(issued.cookie)));
		let legacy = await attempts.issue();
		let recoveredLegacy = await attempts.read(request(pair(legacy.cookie)));

		expect(issued.state).toHaveLength(43);
		expect(issued.verifier).toHaveLength(43);
		expect(issued.challenge).toHaveLength(43);
		let digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(issued.verifier));
		expect(issued.challenge).toBe(Buffer.from(digest).toString("base64url"));
		expect(issued.cookie).toContain("__Host-chopin_oauth_state=");
		expect(issued.cookie).toContain("Path=/");
		expect(issued.cookie).not.toContain(issued.state);
		expect(issued.cookie).not.toContain(returnPath);
		expect(recovered?.state).toBe(issued.state);
		expect(recovered?.verifier).toBe(issued.verifier);
		expect(recovered?.returnPath).toBe(returnPath);
		expect(recoveredLegacy?.state).toBe(legacy.state);
		expect(recoveredLegacy?.returnPath).toBeUndefined();

		let cookie = pair(issued.cookie);
		let tampered = `${cookie.slice(0, -1)}${cookie.endsWith("A") ? "B" : "A"}`;
		expect(await attempts.read(request(tampered))).toBeUndefined();
		now = new Date(issued.expiresAt);
		expect(await attempts.read(request(cookie))).toBeUndefined();
	});
});
