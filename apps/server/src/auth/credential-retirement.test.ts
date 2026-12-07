import { describe, expect, it, spyOn } from "bun:test";

import { keyVaultKeyId } from "../azure/key-vault";
import { GitHubTokenError } from "../github/client";
import { credentialForm } from "../storage/credential-forms";
import { MemoryStorage } from "../storage/memory/adapter";
import { CredentialMoves } from "./credential-moves";
import { KeyVaultHold } from "./key-vault-hold";
import { CredentialSealer } from "./sealing";
import { plannerWork, Sessions, SignInUnsettled } from "./session";

import type { GitHubTokenGrant } from "../github/client";
import type { Lease } from "../storage/model";
import type { CredentialVault } from "./sealing";

const KEY = "https://chopin.vault.azure.net/keys/credentials";
const V1 = "11111111111111111111111111111111";
const V2 = "22222222222222222222222222222222";

let persistence = {
	key: new Uint8Array(32).fill(7),
	origin: "https://chopin.test",
	clientId: "test-app",
};

/**
 * A Key Vault key with versions, which wraps a data key by keeping it: a new key is wrapped with
 * the `current` version, and every call fails while it isn't `up`.
 */
function versionedKeys() {
	let state = { up: true, current: V1, kept: new Map<string, Uint8Array>() };
	let key: CredentialVault["key"] = {
		id: keyVaultKeyId(KEY, "CREDENTIAL_KEY_VAULT_KEY"),
		wrap: async (_algorithm, dataKey) => {
			if (!state.up) throw new Error("Key Vault refused");
			let handle = crypto.getRandomValues(new Uint8Array(256));
			state.kept.set(Buffer.from(handle).toString("hex"), dataKey.slice());
			return { keyId: `${KEY}/${state.current}`, value: handle };
		},
		unwrap: async (_algorithm, wrapped, keyId) => {
			if (!state.up) throw new Error("Key Vault refused");
			return { keyId, value: state.kept.get(Buffer.from(wrapped).toString("hex"))!.slice() };
		},
	};
	return { key, state };
}

/** GitHub's tokens for one authorization: spending a refresh token ends it. */
class GitHubTokens {
	readonly #live = new Map<string, string>();
	readonly revoked: string[] = [];
	#minted = 0;
	/** Runs as GitHub is asked to refresh, before it answers. */
	whileAsked: () => Promise<void> = async () => {};

	grant(name: string): GitHubTokenGrant {
		let minted = {
			accessToken: `ghu_${name}`,
			accessExpiresIn: 28_800,
			refreshToken: `ghr_${name}`,
			refreshExpiresIn: 15_897_600,
		};
		this.#live.set(minted.refreshToken, minted.accessToken);
		return minted;
	}

	refresh = async (refreshToken: string): Promise<GitHubTokenGrant> => {
		await this.whileAsked();
		if (!this.#live.delete(refreshToken)) {
			throw new GitHubTokenError("GitHub rejected the token refresh", 401, true);
		}
		return this.grant(`rotated_${++this.#minted}`);
	};

	/** Access tokens whose next revocation GitHub fails. */
	readonly failRevoke = new Set<string>();
	/** Access tokens whose revocation GitHub fails every time. */
	readonly neverRevoke = new Set<string>();

	revokeToken = async (accessToken: string): Promise<"revoked"> => {
		if (this.failRevoke.delete(accessToken) || this.neverRevoke.has(accessToken)) {
			throw new Error("GitHub didn't answer");
		}
		this.revoked.push(accessToken);
		for (let [refresh, access] of this.#live) {
			if (access === accessToken) this.#live.delete(refresh);
		}
		return "revoked";
	};
}

/** A hold whose waits pass only as the test lets them, one at a time. */
function steppedHold() {
	let waiting: (() => void)[] = [];
	let hold = new KeyVaultHold({
		wait: () => new Promise<void>(resolve => waiting.push(resolve)),
		log: () => {},
	});
	/** Lets the hold's next wait pass, and lets what it then does settle. */
	let step = async () => {
		for (let tries = 0; waiting.length === 0 && tries < 100; tries++) await Bun.sleep(1);
		waiting.shift()?.();
		await Bun.sleep(5);
	};
	return { hold, step };
}

async function world() {
	let { key, state } = versionedKeys();
	let storage = new MemoryStorage();
	let now = new Date("2026-08-13T12:00:00.000Z");
	let clock = () => now;
	await storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now });
	let github = new GitHubTokens();
	let process = (hold: KeyVaultHold, lease?: Lease) =>
		new Sessions(storage, true, clock, {
			persistence: { ...persistence, vault: { key, seal: "key-vault" } },
			refresh: github.refresh,
			revokeToken: github.revokeToken,
			hold,
			...(lease ? { lease: () => lease } : {}),
		});
	return {
		key,
		state,
		storage,
		github,
		process,
		clock,
		advance: (ms: number) => {
			now = new Date(now.getTime() + ms);
		},
	};
}

const RETIRED = `kv:${KEY}/${V1}`;

describe("a sign-in renewed while its form is retired and Key Vault doesn't answer", () => {
	it("is held, stored under the newest version once Key Vault answers, and its custody record goes with it, so the retirement certifies", async () => {
		let { state, storage, github, process, advance } = await world();
		let { hold, step } = steppedHold();
		let sessions = process(hold);
		let issued = await sessions.issue("U_test", github.grant("phone"));
		advance(8 * 60 * 60_000 - 4 * 60_000);
		// While GitHub is asked, the operator adds a key version, retires the one this renewal was
		// prepared under, and Key Vault stops answering.
		github.whileAsked = async () => {
			github.whileAsked = async () => {};
			state.current = V2;
			await storage.credentialForms.retire(RETIRED);
			expect("fencedAt" in await storage.credentialForms.fence(RETIRED)).toBe(true);
			state.up = false;
		};
		expect((await sessions.resolve(issued.id))?.access.token).toBe("ghu_rotated_1");
		// Held: it serves from here, and the census waits for its record.
		expect(hold.status().count).toBe(1);
		let waiting = await storage.credentialForms.census(RETIRED);
		expect(waiting.custody.map(record => [record.kind, record.row])).toEqual([
			["login-renewal", issued.id],
		]);
		expect((await sessions.resolve(issued.id))?.access.token).toBe("ghu_rotated_1");
		// Tried again while Key Vault still doesn't answer: still held.
		await step();
		expect(hold.status().count).toBe(1);
		state.up = true;
		await step();
		expect(hold.status().count).toBe(0);
		let stored = await storage.sessions.get(issued.id, new Date("2026-08-13T20:00:00.000Z"));
		expect(stored?.credentials?.revision).toBe(2);
		expect(credentialForm(stored!.credentials!.ciphertext)).toBe(`kv:${KEY}/${V2}`);
		let certified = await storage.credentialForms.census(RETIRED);
		expect(certified.fencedAt).toBeInstanceOf(Date);
		expect([certified.sealed, certified.unknown, certified.custody]).toEqual([[], [], []]);
		// A process that takes over opens what was stored.
		let next = process(new KeyVaultHold());
		expect(await next.restoreSealed()).toBe(1);
		expect((await next.resolve(issued.id))?.access.token).toBe("ghu_rotated_1");
	});

	it("is lost if its process stops before Key Vault answers: its record still keeps the retirement from certifying, and the sign-in needs a new sign-in", async () => {
		let { state, storage, github, process, advance, clock } = await world();
		let { hold } = steppedHold();
		let sessions = process(hold);
		let issued = await sessions.issue("U_test", github.grant("phone"));
		advance(8 * 60 * 60_000 - 4 * 60_000);
		github.whileAsked = async () => {
			github.whileAsked = async () => {};
			state.current = V2;
			await storage.credentialForms.retire(RETIRED);
			await storage.credentialForms.fence(RETIRED);
			state.up = false;
		};
		expect((await sessions.resolve(issued.id))?.access.token).toBe("ghu_rotated_1");
		expect(hold.status().count).toBe(1);
		// Its process stops while it holds the renewal; Key Vault answers again afterwards.
		state.up = true;
		let next = process(new KeyVaultHold());
		expect(await next.restoreSealed()).toBe(1);
		let census = await storage.credentialForms.census(RETIRED);
		expect(census.custody.map(record => [record.kind, record.row])).toEqual([
			["login-renewal", issued.id],
		]);
		// GitHub spent the refresh token storage keeps: once its access token runs out, the sign-in
		// can't be renewed, and its person signs in again.
		advance(10 * 60_000);
		expect(await next.resolve(issued.id).catch(() => undefined)).toBeUndefined();
		expect((await storage.sessions.get(issued.id, clock()))?.credentials?.revision).toBe(1);
		// Its record still keeps the retirement from certifying: only an operator's acknowledgement,
		// once its process is gone, lets it go on.
		expect((await storage.credentialForms.census(RETIRED)).custody.map(record => record.attempt))
			.toEqual(census.custody.map(record => record.attempt));
	});

	/** A sign-in renewed as its form is retired and Key Vault stops answering: held by `hold`. */
	async function heldRenewal(hold: KeyVaultHold) {
		let held = await world();
		let { state, storage, github, process, advance } = held;
		let sessions = process(hold);
		let issued = await sessions.issue("U_test", github.grant("phone"));
		advance(8 * 60 * 60_000 - 4 * 60_000);
		github.whileAsked = async () => {
			github.whileAsked = async () => {};
			state.current = V2;
			await storage.credentialForms.retire(RETIRED);
			await storage.credentialForms.fence(RETIRED);
			state.up = false;
		};
		expect((await sessions.resolve(issued.id))?.access.token).toBe("ghu_rotated_1");
		expect(hold.status().count).toBe(1);
		return { ...held, sessions, issued };
	}

	it("is revoked at GitHub, that grant alone, as its process hands over before Key Vault answers, and its custody record goes", async () => {
		let { hold } = steppedHold();
		let { state, storage, github, process, advance, clock, sessions, issued } = await heldRenewal(
			hold,
		);
		expect(await hold.handOver(5_000)).toBe(0);
		expect(github.revoked).toEqual(["ghu_rotated_1"]);
		expect(await storage.credentialForms.custody()).toEqual([]);
		// Nothing here serves what was revoked.
		expect(await sessions.resolve(issued.id).catch(() => undefined)).toBeUndefined();
		// What storage keeps is as a crash leaves it: the refresh token GitHub spent, so once its access
		// token runs out, its person signs in again.
		state.up = true;
		let next = process(new KeyVaultHold());
		expect(await next.restoreSealed()).toBe(1);
		advance(10 * 60_000);
		expect(await next.resolve(issued.id).catch(() => undefined)).toBeUndefined();
		expect((await storage.sessions.get(issued.id, clock()))?.credentials?.revision).toBe(1);
	});

	it("keeps its custody record, marked unknown for an operator to acknowledge, where GitHub doesn't revoke it as its process hands over", async () => {
		let { hold } = steppedHold();
		let { storage, github } = await heldRenewal(hold);
		github.neverRevoke.add("ghu_rotated_1");
		let paused = spyOn(Bun, "sleep").mockImplementation(async () => {});
		let warn = spyOn(console, "warn").mockImplementation(() => {});
		try {
			expect(await hold.handOver(5_000)).toBe(0);
		} finally {
			paused.mockRestore();
			warn.mockRestore();
		}
		expect(github.revoked).toEqual([]);
		let [record, ...others] = await storage.credentialForms.custody();
		expect(others).toEqual([]);
		expect([record?.kind, record?.unknownAt instanceof Date]).toEqual(["login-renewal", true]);
		expect(await storage.credentialForms.acknowledge(record!.attempt)).toBe("acknowledged");
	});

	/**
	 * Key Vault answers as its process hands over, and the final try's store goes through, but its
	 * answer is lost: the store lands only later, at `land`.
	 */
	async function storeStillLanding() {
		let { hold } = steppedHold();
		let held = await heldRenewal(hold);
		let { state, storage } = held;
		state.up = true;
		let rotate = storage.sessions.rotate.bind(storage.sessions);
		let landing: (() => Promise<boolean>) | undefined;
		storage.sessions.rotate = async (...args) => {
			landing = () => rotate(...args);
			throw new Error("the connection closed before the answer came");
		};
		return { ...held, hold, land: async () => await landing?.() };
	}

	it("isn't revoked as its process hands over where a store of it, whose answer was lost, lands as storage decides", async () => {
		let { storage, github, hold, land, issued, clock } = await storeStillLanding();
		let unknown = storage.credentialForms.unknown.bind(storage.credentialForms);
		storage.credentialForms.unknown = async attempt => {
			await land();
			return unknown(attempt);
		};
		expect(await hold.handOver(5_000)).toBe(0);
		expect(github.revoked).toEqual([]);
		expect((await storage.sessions.get(issued.id, clock()))?.credentials?.revision).toBe(2);
		expect(await storage.credentialForms.custody()).toEqual([]);
	});

	it("is never stored once its process let go of it, though a store of it whose answer was lost lands after", async () => {
		let { storage, github, hold, land, issued, clock } = await storeStillLanding();
		let unknown = storage.credentialForms.unknown.bind(storage.credentialForms);
		storage.credentialForms.unknown = async attempt => {
			let marked = await unknown(attempt);
			await land();
			return marked;
		};
		expect(await hold.handOver(5_000)).toBe(0);
		expect(github.revoked).toEqual(["ghu_rotated_1"]);
		expect(await land()).toBe(false);
		expect((await storage.sessions.get(issued.id, clock()))?.credentials?.revision).toBe(1);
		expect(await storage.credentialForms.custody()).toEqual([]);
	});

	it("is never kept where its ended login's revocation is owed once its process let go of it, though a keep of it whose answer was lost lands after", async () => {
		let { hold } = steppedHold();
		let { state, storage, github, issued, clock } = await heldRenewal(hold);
		// Its login ends while it is held: what GitHub gave is to be kept where its revocation is owed.
		expect(await storage.sessions.delete(issued.id)).toBe(true);
		state.up = true;
		let restage = storage.revocationsOwed.restage.bind(storage.revocationsOwed);
		let landing: (() => Promise<boolean>) | undefined;
		storage.revocationsOwed.restage = async (...args) => {
			landing = () => restage(...args);
			throw new Error("the connection closed before the answer came");
		};
		let unknown = storage.credentialForms.unknown.bind(storage.credentialForms);
		storage.credentialForms.unknown = async attempt => {
			let marked = await unknown(attempt);
			await landing?.();
			return marked;
		};
		let warn = spyOn(console, "warn").mockImplementation(() => {});
		try {
			expect(await hold.handOver(5_000)).toBe(0);
		} finally {
			warn.mockRestore();
		}
		expect(github.revoked).toEqual(["ghu_rotated_1"]);
		// What storage owes is still the login's last stored revision, under the renewal's claim.
		let [owed] = await storage.revocationsOwed.due(
			new Date(clock().getTime() + 24 * 60 * 60_000),
			10,
		);
		expect([owed?.session.id, owed?.credentials.revision, !!owed?.presented]).toEqual([
			issued.id,
			1,
			true,
		]);
		expect(await storage.credentialForms.custody()).toEqual([]);
	});
});

describe("a renewal's store whose answer was lost", () => {
	it("is taken as stored once its custody record is gone, and what GitHub gave isn't revoked", async () => {
		let { state, storage, github, process, advance } = await world();
		let { hold, step } = steppedHold();
		let sessions = process(hold);
		let issued = await sessions.issue("U_test", github.grant("phone"));
		advance(8 * 60 * 60_000 - 4 * 60_000);
		github.whileAsked = async () => {
			github.whileAsked = async () => {};
			state.current = V2;
			await storage.credentialForms.retire(RETIRED);
			await storage.credentialForms.fence(RETIRED);
			state.up = false;
		};
		expect((await sessions.resolve(issued.id))?.access.token).toBe("ghu_rotated_1");
		expect(hold.status().count).toBe(1);
		// Key Vault answers; the held store goes through, but its answer is lost.
		state.up = true;
		let rotate = storage.sessions.rotate.bind(storage.sessions);
		let lose = true;
		storage.sessions.rotate = async (...args) => {
			let saved = await rotate(...args);
			if (lose) {
				lose = false;
				throw new Error("the connection closed before the answer came");
			}
			return saved;
		};
		await step();
		expect(hold.status().count).toBe(1);
		await step();
		expect(hold.status().count).toBe(0);
		expect(github.revoked).toEqual([]);
		expect(
			(await storage.sessions.get(issued.id, new Date("2026-08-13T20:00:00.000Z")))?.credentials
				?.revision,
		)
			.toBe(2);
		expect(await storage.credentialForms.custody()).toEqual([]);
	});

	it("is taken as stored right away where its custody record is gone, and isn't revoked", async () => {
		let { storage, github, process, advance } = await world();
		let sessions = process(new KeyVaultHold());
		let issued = await sessions.issue("U_test", github.grant("phone"));
		advance(8 * 60 * 60_000 - 4 * 60_000);
		let rotate = storage.sessions.rotate.bind(storage.sessions);
		let lose = true;
		storage.sessions.rotate = async (...args) => {
			let saved = await rotate(...args);
			if (lose) {
				lose = false;
				throw new Error("the connection closed before the answer came");
			}
			return saved;
		};
		// Stored again, it finds the revision its first store wrote, and its record gone with it.
		expect((await sessions.resolve(issued.id))?.access.token).toBe("ghu_rotated_1");
		expect(github.revoked).toEqual([]);
		expect(await storage.credentialForms.custody()).toEqual([]);
	});
});

describe("a renewal whose store storage can't confirm, twice", () => {
	it("ends its login, though the first store may have gone through: whichever revision storage kept is owed, and every grant is revoked", async () => {
		let { storage, github, process, advance, clock } = await world();
		let lease = (await storage.leases.acquire(`writer-${crypto.randomUUID()}`, "owner", 60_000))!;
		let sessions = process(new KeyVaultHold(), lease);
		let issued = await sessions.issue("U_test", github.grant("phone"));
		advance(8 * 60 * 60_000 - 4 * 60_000);
		let rotate = storage.sessions.rotate.bind(storage.sessions);
		let calls = 0;
		storage.sessions.rotate = async (...args) => {
			// The first store goes through and its answer is lost; storage then stops answering.
			if (++calls === 1) await rotate(...args);
			throw new Error("the connection closed before the answer came");
		};
		// GitHub fails the new grant's first revocation: it is held, and revoked as it is tried again.
		github.failRevoke.add("ghu_rotated_1");
		let warn = spyOn(console, "warn").mockImplementation(() => {});
		let cookie = (await storage.sessions.get(issued.id, clock()))
			&& issued.cookie.split(";", 1)[0]!;
		let request = new Request(`${persistence.origin}/api/session`, {
			headers: { cookie: cookie! },
		});
		try {
			// Nothing unstored is served: the browser is signed out, and its person signs in again.
			expect(await sessions.authenticate(request)).toBeUndefined();
			expect(
				warn.mock.calls.some(call =>
					String(call[0]).includes(`renewed sign-in ${issued.id.slice(0, 8)}`)
					&& String(call[0]).includes("twice")
				),
			).toBe(true);
			storage.sessions.rotate = rotate;
			await sessions.revocations();
			expect(await storage.sessions.get(issued.id, clock())).toBeUndefined();
			expect(await sessions.authenticate(request)).toBeUndefined();
			// What the first store kept is owed, and revoked from there; the new grant, refused once by
			// GitHub, is revoked as it is tried again.
			expect(await sessions.revokeOwed()).toBe(1);
			expect(github.revoked).toContain("ghu_rotated_1");
		} finally {
			warn.mockRestore();
		}
		expect((await storage.revocationsOwed.count()).count).toBe(0);
		expect(await storage.credentialForms.custody()).toEqual([]);
	});
});

describe("a grant GitHub gives only to be revoked, while its form is retired", () => {
	it("is revoked at once where its store is refused, and GitHub's confirmation settles its custody record", async () => {
		let { state, storage, github, process, advance } = await world();
		let writerLease = async () =>
			(await storage.leases.acquire(`writer-${crypto.randomUUID()}`, "owner", 60_000))!;
		let leaving = process(new KeyVaultHold(), await writerLease());
		let issued = await leaving.issue("U_test", github.grant("phone"));
		let cookie = issued.cookie.split(";", 1)[0]!;
		let request = new Request(`${persistence.origin}/api/session`, { headers: { cookie } });
		// Signed out as the writer drains, once its access token has run out: the next writer revokes
		// what is owed by its refresh token.
		advance(8 * 60 * 60_000 + 60_000);
		leaving.stopRefreshing();
		expect(await leaving.revoke(request)).toBe(issued.id);
		await leaving.revocations();
		let next = process(new KeyVaultHold(), await writerLease());
		// While GitHub is asked, the form the grant was prepared under is retired, and Key Vault stops
		// answering: the grant can't be kept where it is owed, so it is revoked at once.
		github.whileAsked = async () => {
			github.whileAsked = async () => {};
			state.current = V2;
			await storage.credentialForms.retire(RETIRED);
			await storage.credentialForms.fence(RETIRED);
			state.up = false;
		};
		expect(await next.revokeOwed()).toBe(1);
		expect(github.revoked).toEqual(["ghu_rotated_1"]);
		let census = await storage.credentialForms.census(RETIRED);
		expect([census.sealed, census.custody]).toEqual([[], []]);
		expect((await storage.revocationsOwed.count()).count).toBe(0);
	});
});

describe("a sign-in's grant, while its form is retired", () => {
	it("is recorded before its code is redeemed, and stored under the newest version where its form was fenced meanwhile, which settles it", async () => {
		let { state, storage, github, process } = await world();
		let sessions = process(new KeyVaultHold());
		let signIn = (await sessions.signingIn())!;
		expect(signIn.sealing.form).toBe(RETIRED);
		expect((await storage.credentialForms.custody()).map(record => [record.kind, record.row]))
			.toEqual([["login-sign-in", signIn.id]]);
		// The code is redeemed while the operator retires the form its seal was prepared under.
		state.current = V2;
		await storage.credentialForms.retire(RETIRED);
		await storage.credentialForms.fence(RETIRED);
		let issued = await sessions.issue("U_test", github.grant("phone"), undefined, signIn);
		expect(issued.id).toBe(signIn.id);
		let stored = await storage.sessions.get(issued.id, new Date("2026-08-13T12:00:00.000Z"));
		expect(credentialForm(stored!.credentials!.ciphertext)).toBe(`kv:${KEY}/${V2}`);
		expect(await storage.credentialForms.custody()).toEqual([]);
	});

	it("settles as GitHub refuses its code, is revoked where it isn't stored, and stands as unknown where GitHub's answer was lost", async () => {
		let { storage, github, process } = await world();
		let sessions = process(new KeyVaultHold());
		// GitHub named an OAuth error: it gave nothing.
		let refused = (await sessions.signingIn())!;
		await sessions.signInLost(refused, {
			error: new GitHubTokenError("GitHub rejected the OAuth exchange", 502, false, true),
		});
		let unstored = (await sessions.signingIn())!;
		await sessions.signInLost(unstored, { grant: github.grant("elsewhere") });
		await sessions.revocations();
		expect(github.revoked).toEqual(["ghu_elsewhere"]);
		// GitHub failed, or couldn't be reached: it may have given a grant nobody has.
		let failed = (await sessions.signingIn())!;
		await sessions.signInLost(failed, {
			error: new GitHubTokenError("GitHub rejected the OAuth exchange", 502),
		});
		let lost = (await sessions.signingIn())!;
		await sessions.signInLost(lost, { error: new Error("GitHub OAuth is unavailable") });
		await Bun.sleep(5);
		let custody = await storage.credentialForms.custody();
		expect(custody.map(record => record.attempt).toSorted()).toEqual(
			[failed.attempt, lost.attempt].toSorted(),
		);
		expect(custody.every(record => record.unknownAt instanceof Date)).toBe(true);
	});

	it("is the login's where its store went through though its answer was lost, and isn't revoked where storage can't say", async () => {
		let { storage, github, process } = await world();
		let sessions = process(new KeyVaultHold());
		let signIn = (await sessions.signingIn())!;
		let create = storage.sessions.create.bind(storage.sessions);
		let lost = true;
		storage.sessions.create = async (input, attempt) => {
			await create(input, attempt);
			if (lost) {
				lost = false;
				throw new Error("the connection closed before the answer came");
			}
		};
		// Written again, it finds its login there already: that is the sign-in.
		let issued = await sessions.issue("U_test", github.grant("phone"), undefined, signIn);
		expect(issued.id).toBe(signIn.id);
		expect(github.revoked).toEqual([]);
		expect(await storage.credentialForms.custody()).toEqual([]);
		// Storage doesn't answer either time: what GitHub gave may be a login's, so it isn't revoked.
		storage.sessions.create = async () => {
			throw new Error("the connection closed before the answer came");
		};
		let unsettled = (await sessions.signingIn())!;
		let failing = await sessions.issue("U_test", github.grant("laptop"), undefined, unsettled)
			.catch(err => err);
		expect(failing).toBeInstanceOf(SignInUnsettled);
		await sessions.signInLost(unsettled, { unsettled: true });
		await Bun.sleep(5);
		expect(github.revoked).toEqual([]);
		let [record] = await storage.credentialForms.custody();
		expect([record?.attempt, record?.unknownAt instanceof Date]).toEqual([unsettled.attempt, true]);
	});
});

describe("the job that moves stored credentials off a form being retired", () => {
	/** The job, moving a process's logins as `sessions` opens them, its log kept in `lines`. */
	function mover(
		storage: MemoryStorage,
		sessions: Sessions,
		key: CredentialVault["key"],
		writer = () => true,
	) {
		let lines: string[] = [];
		let sealer = new CredentialSealer(persistence.key, "chopin:test-target:v1", {
			key,
			seal: "key-vault",
		});
		let job = new CredentialMoves({
			storage,
			movers: {
				"web_sessions.credential_ciphertext": value => sessions.moveStored(value),
				"web_sessions.held_ciphertext": value => sessions.moveStored(value),
				"revocations_owed.ciphertext": value => sessions.moveStored(value),
			},
			target: async () => (await sealer.prepare()).form,
			writer,
			log: line => lines.push(line),
		});
		return { job, lines };
	}

	/** A sign-in, one signed out while a Planner turn rests on it, and one whose revocation is owed. */
	async function logins(storage: MemoryStorage, sessions: Sessions, github: GitHubTokens) {
		let live = await sessions.issue("U_test", github.grant("live"));
		let kept = await sessions.issue("U_test", github.grant("kept"));
		let cookie = (issued: { cookie: string }) =>
			new Request(`${persistence.origin}/api/session`, {
				headers: { cookie: issued.cookie.split(";", 1)[0]! },
			});
		expect(await sessions.rest(kept.id, plannerWork("D_planning"), { session: "S_1", turn: "T_1" }))
			.toBe(true);
		await sessions.revoke(cookie(kept));
		// Another process ended one, and storage owes its grant's revocation.
		let ended = await sessions.issue("U_test", github.grant("ended"));
		expect(await storage.sessions.delete(ended.id)).toBe(true);
		expect(await storage.revocationsOwed.get(ended.id)).toBeDefined();
		return { live, kept, ended };
	}

	it("moves every login's credentials, held or owed, to the newest version, so the census certifies the retired one, and each still opens", async () => {
		let { key, state, storage, github, process } = await world();
		let sessions = process(new KeyVaultHold());
		let { live, ended } = await logins(storage, sessions, github);
		let before = await storage.sessions.get(live.id, new Date("2026-08-13T12:00:00.000Z"));
		// An operator adds a key version and retires the one these were sealed under.
		state.current = V2;
		await storage.credentialForms.retire(RETIRED);
		let { job, lines } = mover(storage, sessions, key);
		let pass = await job.pass();
		expect(pass.columns).toEqual({
			"web_sessions.credential_ciphertext": { moved: 1 },
			"web_sessions.held_ciphertext": { moved: 1 },
			"revocations_owed.ciphertext": { moved: 1 },
		});
		expect(pass.target).toBe(`kv:${KEY}/${V2}`);
		expect(lines).toEqual([
			`[credentials] moved 3 stored credentials off ${RETIRED} to kv:${KEY}/${V2}.`,
		]);
		let after = await storage.sessions.get(live.id, new Date("2026-08-13T12:00:00.000Z"));
		expect(credentialForm(after!.credentials!.ciphertext)).toBe(`kv:${KEY}/${V2}`);
		expect(after!.credentials!.revision).toBe(before!.credentials!.revision);
		expect("fencedAt" in await storage.credentialForms.fence(RETIRED)).toBe(true);
		let census = await storage.credentialForms.census(RETIRED);
		expect([census.sealed, census.unknown, census.custody]).toEqual([[], [], []]);
		// A process that takes over opens both, and the kept one still serves its turn only.
		let lease = (await storage.leases.acquire("writer", "next", 60_000))!;
		let next = process(new KeyVaultHold(), lease);
		expect(await next.restoreSealed()).toBe(2);
		expect((await next.resolve(live.id))?.access.token).toBe("ghu_live");
		expect((await next.forWork("U_test", { document: "D_planning", session: "S_1" }))?.access.token)
			.toBe("ghu_live");
		// And what is owed is revoked with the grant it holds.
		expect(await next.revokeOwed()).toBe(1);
		expect(github.revoked).toContain("ghu_ended");
		expect(await storage.revocationsOwed.get(ended.id)).toBeUndefined();
	});

	it("moves nothing while no form is being retired, so earlier credentials stay as they are", async () => {
		let { key, state, storage, github, process } = await world();
		let sessions = process(new KeyVaultHold());
		let issued = await sessions.issue("U_test", github.grant("phone"));
		state.current = V2;
		let { job, lines } = mover(storage, sessions, key);
		expect(await job.pass()).toEqual({ retiring: [], columns: {} });
		expect(lines).toEqual([]);
		let stored = await storage.sessions.get(issued.id, new Date("2026-08-13T12:00:00.000Z"));
		expect(credentialForm(stored!.credentials!.ciphertext)).toBe(RETIRED);
	});

	it("leaves a renewal that lands first as it stored it, and a renewal it moves under stores its successor over the moved bytes", async () => {
		let { key, state, storage, github, process, advance } = await world();
		let sessions = process(new KeyVaultHold());
		let first = await sessions.issue("U_test", github.grant("first"));
		await sessions.issue("U_test", github.grant("second"));
		state.current = V2;
		await storage.credentialForms.retire(RETIRED);
		advance(8 * 60 * 60_000 - 4 * 60_000);
		let { job } = mover(storage, sessions, key);
		// The first login renews while the job is about to write it: the renewal stands.
		let move = storage.credentialForms.move.bind(storage.credentialForms);
		storage.credentialForms.move = async (value, bytes, lease) => {
			storage.credentialForms.move = move;
			expect((await sessions.resolve(first.id))?.access.token).toBe("ghu_rotated_1");
			return move(value, bytes, lease);
		};
		let pass = await job.pass();
		expect(pass.columns["web_sessions.credential_ciphertext"]).toEqual({ lost: 1, moved: 1 });
		let stored = await storage.sessions.get(first.id, new Date("2026-08-13T20:00:00.000Z"));
		expect(stored?.credentials?.revision).toBe(2);
		// The second renews while GitHub is asked, and a pass moves it meanwhile: its successor stores.
		await storage.credentialForms.unretire(RETIRED);
		state.current = V1;
		let again = await sessions.issue("U_test", github.grant("third"));
		state.current = V2;
		await storage.credentialForms.retire(RETIRED);
		advance(8 * 60 * 60_000 - 4 * 60_000);
		github.whileAsked = async () => {
			github.whileAsked = async () => {};
			expect((await job.pass()).columns["web_sessions.credential_ciphertext"]).toEqual({
				moved: 1,
			});
		};
		expect((await sessions.resolve(again.id))?.access.token).toBe("ghu_rotated_2");
		let renewed = await storage.sessions.get(again.id, new Date("2026-08-14T04:00:00.000Z"));
		expect(renewed?.credentials?.revision).toBe(2);
		let next = process(new KeyVaultHold());
		expect(await next.restoreSealed()).toBe(3);
		expect((await next.resolve(again.id))?.access.token).toBe("ghu_rotated_2");
		expect(credentialForm(renewed!.credentials!.ciphertext)).toBe(`kv:${KEY}/${V2}`);
	});

	it("stops, having moved nothing, where Key Vault doesn't answer, where new credentials are sealed under a form being retired, or once its process isn't the writer", async () => {
		let { key, state, storage, github, process } = await world();
		let sessions = process(new KeyVaultHold());
		let issued = await sessions.issue("U_test", github.grant("phone"));
		state.current = V2;
		await storage.credentialForms.retire(RETIRED);
		state.up = false;
		let { job, lines } = mover(storage, sessions, key);
		expect((await job.pass()).stopped).toBe("key-vault");
		state.up = true;
		await storage.credentialForms.retire("kv:*");
		expect((await job.pass()).stopped).toBe("target-retiring");
		await storage.credentialForms.unretire("kv:*");
		let writer = false;
		expect((await mover(storage, sessions, key, () => writer).job.pass()).stopped).toBe("writer");
		expect(lines[0]).toBe(
			`[credentials] moved 0 stored credentials off ${RETIRED}; stopped: Key Vault didn't answer; the next pass tries again.`,
		);
		expect(lines[1]).toEndWith(
			`to kv:${KEY}/${V2}; stopped: new credentials are sealed under a form being retired, so there is nowhere to move them; set CREDENTIAL_SEAL, or the key version, to a form that isn't being retired.`,
		);
		expect(lines).toHaveLength(2);
		let stored = await storage.sessions.get(issued.id, new Date("2026-08-13T12:00:00.000Z"));
		expect(credentialForm(stored!.credentials!.ciphertext)).toBe(RETIRED);
		expect((await storage.credentialForms.census(RETIRED)).sealed).toEqual([{
			column: "web_sessions.credential_ciphertext",
			count: 1,
			rows: [issued.id],
		}]);
	});

	it("leaves a login this deployment can't open where it is, and says so, so the census still names it", async () => {
		let { key, state, storage, github, process } = await world();
		let theirs = new Sessions(storage, true, () => new Date("2026-08-13T12:00:00.000Z"), {
			persistence: {
				...persistence,
				key: new Uint8Array(32).fill(9),
				vault: { key, seal: "key-vault" },
			},
		});
		let foreign = await theirs.issue("U_test", github.grant("theirs"));
		let sessions = process(new KeyVaultHold());
		state.current = V2;
		await storage.credentialForms.retire(RETIRED);
		let { job, lines } = mover(storage, sessions, key);
		expect((await job.pass()).columns).toEqual({
			"web_sessions.credential_ciphertext": { unopenable: 1 },
		});
		expect(lines).toEqual([
			`[credentials] moved 0 stored credentials off ${RETIRED} to kv:${KEY}/${V2}; left 1 this deployment can't open.`,
		]);
		expect((await storage.credentialForms.census(RETIRED)).sealed[0]?.rows).toEqual([foreign.id]);
	});
});
