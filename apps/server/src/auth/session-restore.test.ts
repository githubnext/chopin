import { describe, expect, it, spyOn } from "bun:test";

import { keyVaultKeyId } from "../azure/key-vault";
import { GitHubTokenError } from "../github/client";
import { MemoryStorage } from "../storage/memory/adapter";
import { CredentialSealer } from "./sealing";
import { Sessions } from "./session";

import type { GitHubTokenGrant } from "../github/client";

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

/** A Key Vault key that can be taken down (`state.up`). */
function vaultKey() {
	let state = { up: true, kept: new Map<string, Uint8Array>() };
	let key = {
		id: keyVaultKeyId(
			"https://chopin.vault.azure.net/keys/credentials",
			"CREDENTIAL_KEY_VAULT_KEY",
		),
		wrap: async (_algorithm: "RSA-OAEP-256", dataKey: Uint8Array) => {
			if (!state.up) throw new Error("Key Vault refused");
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
 * A login signed in on one process, and the next writer, which started while Key Vault was down:
 * the login waits for it to open it again. Its browser's next request restores it (`authenticate`),
 * and the writer's retry opens it too (`restoreSealed`).
 */
async function restarted() {
	let { key, state } = vaultKey();
	let storage = new MemoryStorage();
	let now = new Date("2026-08-13T12:00:00.000Z");
	await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
	let gh = github();
	let revoked: string[] = [];
	let process = () =>
		new Sessions(storage, true, () => now, {
			persistence: { ...PERSISTENCE, vault: { key, seal: "key-vault" } },
			refresh: refreshToken => gh.refresh(refreshToken),
			revokeToken: async (token: string) => {
				revoked.push(token);
			},
		});
	let issued = await process().issue("U_test", GRANT);
	let request = new Request(`${PERSISTENCE.origin}/api/session`, {
		headers: { cookie: issued.cookie.split(";", 1)[0]! },
	});
	state.up = false;
	let next = process();
	expect(await next.restoreSealed()).toBe(0);
	state.up = true;
	return {
		storage,
		gh,
		revoked,
		next,
		id: issued.id,
		/** Its browser's request, restoring the login and answered with it as it then is. */
		browse: () => next.authenticate(request),
		/** Its browser's request restoring the login alone, waiting on no renewal of it (`named`). */
		restore: () => next.named(request),
		/** The writer's retry of the login Key Vault couldn't open. */
		retry: () => next.restoreSealed(new Set([issued.id])),
		/** Its access token due, as a minute before it expires. */
		due() {
			now = new Date(now.getTime() + GRANT.accessExpiresIn * 1_000 - 60_000);
		},
		/** Two minutes on, past the grace a claim on a refresh token is taken over after. */
		later() {
			now = new Date(now.getTime() + 120_000);
		},
		clock: () => now,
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

describe("a browser's restore of a login this process opened meanwhile", () => {
	it("keeps what GitHub gave a renewal as the login's, when it lands while the renewal asks GitHub", async () => {
		let login = await restarted();
		// The browser's restore reads the login after the retry opened it, and a renewal asked GitHub.
		let reading = holdNext(login.storage.sessions, "get");
		let restoring = login.restore();
		await reading.entered;
		expect(await login.retry()).toBe(1);
		login.due();
		let answering = login.gh.holdNext();
		let renewing = login.next.resolve(login.id);
		await answering.entered;
		// The restore lands, then GitHub answers.
		reading.open();
		expect(await restoring).toBe(login.id);
		answering.open();
		expect((await renewing)?.access.token).toBe("ghu_1");
		expect((await login.browse())?.access.token).toBe("ghu_1");
		await login.next.revocations();
		expect(login.revoked).toEqual([]);
		expect((await login.storage.sessions.get(login.id, login.clock()))?.credentials?.revision)
			.toBe(2);
		login.later();
		expect((await login.next.resolve(login.id))?.access.token).toBe("ghu_1");
	});
});

/**
 * A login one process signed in, and the next writer, which restores it (`restoreSealed`) while its
 * read of GitHub's refusals, the last before it holds what it opened, waits at `refusals`.
 */
async function takingOver() {
	let storage = new MemoryStorage();
	let now = new Date("2026-08-13T12:00:00.000Z");
	await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
	let revoked: string[] = [];
	let process = () =>
		new Sessions(storage, true, () => now, {
			persistence: PERSISTENCE,
			revokeToken: async (token: string) => {
				revoked.push(token);
			},
		});
	let issued = await process().issue("U_test", GRANT);
	let request = new Request(`${PERSISTENCE.origin}/api/session`, {
		headers: { cookie: issued.cookie.split(";", 1)[0]! },
	});
	let next = process();
	let refusals = holdNext(storage.githubRefusals, "lastRefusedAmong");
	let restoring = next.restoreSealed();
	await refusals.entered;
	return { storage, next, id: issued.id, request, refusals, restoring, clock: () => now, revoked };
}

describe("the next writer's restore of every stored login", () => {
	it("doesn't hold a login its browser signed out of after the restore read it", async () => {
		let login = await takingOver();
		// The browser's request restores the login here, and it signs out.
		expect((await login.next.authenticate(login.request))?.access.token).toBe("ghu_signed_in");
		expect(await login.next.revoke(login.request)).toBe(login.id);
		expect(await login.storage.sessions.get(login.id, login.clock())).toBeUndefined();
		login.refusals.open();
		expect(await login.restoring).toBe(0);
		expect(login.next.held(login.id)).toBe(false);
		expect(await login.next.resolve(login.id)).toBeUndefined();
	});

	it("doesn't hold a login GitHub's refusal of its person ended after the restore read it", async () => {
		let login = await takingOver();
		expect((await login.next.authenticate(login.request))?.access.token).toBe("ghu_signed_in");
		let at = new Date(login.clock().getTime() + 1);
		expect(await login.storage.githubRefusals.refuse("U_test", at, at)).toBe(true);
		await login.next.revokedAtGitHub("U_test", at);
		expect(await login.storage.sessions.get(login.id, login.clock())).toBeUndefined();
		login.refusals.open();
		expect(await login.restoring).toBe(0);
		expect(login.next.held(login.id)).toBe(false);
		expect(await login.next.resolve(login.id)).toBeUndefined();
	});

	it("doesn't hold a login its browser signed out of after the restore read it, where this process couldn't open it for that browser", async () => {
		let login = await takingOver();
		// The browser's sign-out can't open the login here: it is deleted in storage all the same.
		let opening = spyOn(CredentialSealer.prototype, "open").mockImplementation(() => {
			throw new Error("can't open");
		});
		try {
			expect(await login.next.revoke(login.request)).toBe(login.id);
		} finally {
			opening.mockRestore();
		}
		expect(await login.storage.sessions.get(login.id, login.clock())).toBeUndefined();
		login.refusals.open();
		expect(await login.restoring).toBe(0);
		expect(login.next.held(login.id)).toBe(false);
		expect(await login.next.resolve(login.id)).toBeUndefined();
	});
});
