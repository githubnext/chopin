import { afterEach, expect, it, spyOn } from "bun:test";

import { keyVaultKeyId } from "../azure/key-vault";
import { testLease } from "../storage/contract-support";
import { credentialForm } from "../storage/credential-forms";
import { MemoryStorage } from "../storage/memory/adapter";
import { storedMachineMay } from "../testing/machine-may";
import { accountOf, aiAccountKey, bindingVerifies } from "./credential-binding";
import { AiCredentials } from "./credentials";

import type { CredentialVault } from "../auth/sealing";

const KEY = "https://chopin.vault.azure.net/keys/credentials";
const V1 = "11111111111111111111111111111111";
const V2 = "22222222222222222222222222222222";
const DEPLOYMENT_KEY = new Uint8Array(32).fill(5);
const ACCOUNT_KEY = aiAccountKey(DEPLOYMENT_KEY);

let servers: Array<{ stop: (force: boolean) => void }> = [];
afterEach(() => {
	for (let server of servers) server.stop(true);
	servers = [];
});

/** A Key Vault key with versions: a new key is wrapped with `current`. */
function versionedKeys() {
	let state = { current: V1, kept: new Map<string, Uint8Array>() };
	let key: CredentialVault["key"] = {
		id: keyVaultKeyId(KEY, "CREDENTIAL_KEY_VAULT_KEY"),
		wrap: async (_algorithm, dataKey) => {
			let handle = crypto.getRandomValues(new Uint8Array(256));
			state.kept.set(Buffer.from(handle).toString("hex"), dataKey.slice());
			return { keyId: `${KEY}/${state.current}`, value: handle };
		},
		unwrap: async (_algorithm, wrapped, keyId) => ({
			keyId,
			value: state.kept.get(Buffer.from(wrapped).toString("hex"))!.slice(),
		}),
	};
	return { key, state };
}

/** Claude's token endpoint: each answer a new pair, after `beforeAnswer` runs. */
function claudeTokens() {
	let issued = 0;
	let control = { beforeAnswer: async () => {} };
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch() {
			await control.beforeAnswer();
			issued++;
			return Response.json({
				access_token: `claude-access-${issued}`,
				refresh_token: `claude-refresh-${issued}`,
				expires_in: 3600,
			});
		},
	});
	servers.push(server);
	return { url: `http://127.0.0.1:${server.port}/v1/oauth/token`, control };
}

/** Mona, signed in to Claude, sealed under Key Vault key version 1. */
async function signedIn() {
	let now = new Date("2026-10-09T12:00:00.000Z");
	let storage = new MemoryStorage();
	await storage.users.put({ id: "U_mona", login: "mona", avatarUrl: "avatar", now });
	let lease = await testLease(storage);
	let { key, state } = versionedKeys();
	let claude = claudeTokens();
	let credentials = new AiCredentials({
		storage,
		machineMay: storedMachineMay(storage.machines),
		key: DEPLOYMENT_KEY,
		vault: { key, seal: "key-vault" },
		origin: "https://chopin.test",
		clock: () => now,
		githubToken: async () => undefined,
		copilotToken: async () => undefined,
		signIns: { claude: { token: claude.url } },
		lease: () => lease,
	});
	let started = new URL(credentials.startSignIn("U_mona", "claude").url);
	await credentials.completeSignIn(
		"U_mona",
		"claude",
		`claude-code#${started.searchParams.get("state")}`,
	);
	return {
		storage,
		lease,
		state,
		claude,
		credentials,
		stored: async () => (await storage.aiCredentials.get("U_mona", "claude"))!,
		/** Past the access token's end, so its next use renews it. */
		due: () => {
			now = new Date(now.getTime() + 2 * 60 * 60_000);
		},
		/** A use of the sign-in, which renews it when due. */
		use: async () =>
			(await credentials.list("U_mona")).find(account => account.provider === "claude"),
	};
}

it("a sign-in made now names an account of its own, which a move to a new key version keeps, as does a renewal begun before the move", async () => {
	let signIn = await signedIn();
	let first = await signIn.stored();
	let account = accountOf(ACCOUNT_KEY, first);
	expect([first.account, bindingVerifies(ACCOUNT_KEY, first), first.tokensBound])
		.toEqual([account, true, true]);
	// The operator adds a key version; while Claude answers a renewal, the row is moved to it.
	signIn.state.current = V2;
	signIn.due();
	let moved: string | undefined;
	signIn.claude.control.beforeAnswer = async () => {
		signIn.claude.control.beforeAnswer = async () => {};
		moved = await signIn.credentials.moveStored("U_mona", "claude");
	};
	expect((await signIn.use())?.unchecked).toBeUndefined();
	expect(moved).toBe("moved");
	let after = await signIn.stored();
	// The renewal stored its pair over the moved row, bound to the same account over both.
	expect(after.tokens).toBeDefined();
	expect(credentialForm(after.ciphertext!)).toBe(`kv:${KEY}/${V2}`);
	expect([accountOf(ACCOUNT_KEY, after), bindingVerifies(ACCOUNT_KEY, after), after.tokensBound])
		.toEqual([account, true, true]);
	// Moved again from the row as it is now, it keeps its account too.
	expect(await signIn.credentials.moveStored("U_mona", "claude")).toBe("moved");
	expect(accountOf(ACCOUNT_KEY, await signIn.stored())).toBe(account);
});

it("a renewal begun on a row written before connections were bound keeps the account a move bound meanwhile", async () => {
	let signIn = await signedIn();
	let { account: _, accountMac: __, tokensBound: ___, ...legacy } = await signIn.stored();
	await signIn.storage.aiCredentials.put(signIn.lease, legacy);
	let account = accountOf(ACCOUNT_KEY, await signIn.stored());
	signIn.state.current = V2;
	signIn.due();
	signIn.claude.control.beforeAnswer = async () => {
		signIn.claude.control.beforeAnswer = async () => {};
		expect(await signIn.credentials.moveStored("U_mona", "claude")).toBe("moved");
	};
	expect((await signIn.use())?.unchecked).toBeUndefined();
	let after = await signIn.stored();
	expect(after.tokens).toBeDefined();
	expect([accountOf(ACCOUNT_KEY, after), bindingVerifies(ACCOUNT_KEY, after), after.tokensBound])
		.toEqual([account, true, false]);
});

it("a renewal after a pair storage couldn't take is saved renews from the row as stored, keeping its account", async () => {
	let signIn = await signedIn();
	let account = accountOf(ACCOUNT_KEY, await signIn.stored());
	let refreshed = signIn.storage.aiCredentials.refreshed.bind(signIn.storage.aiCredentials);
	let fail = true;
	signIn.storage.aiCredentials.refreshed = async (...args) => {
		if (fail) {
			fail = false;
			throw new Error("the connection closed before the answer came");
		}
		return refreshed(...args);
	};
	let warn = spyOn(console, "warn").mockImplementation(() => {});
	try {
		// Renewed, but storage didn't take the pair: it is kept to save with the next use.
		signIn.due();
		await signIn.use();
		expect((await signIn.stored()).tokens).toBeUndefined();
		// Due again: the kept pair is saved, and renewed from the row as storage keeps it then.
		signIn.due();
		await signIn.use();
	} finally {
		warn.mockRestore();
	}
	let after = await signIn.stored();
	expect(after.tokens).toBeDefined();
	expect([accountOf(ACCOUNT_KEY, after), bindingVerifies(ACCOUNT_KEY, after)]).toEqual([
		account,
		true,
	]);
});

it("a sign-in replaces only the connection it began from: a rewrite made meanwhile at the same time, its account left stale, isn't taken for it", async () => {
	let signIn = await signedIn();
	let read = await signIn.stored();
	let rewritten = {
		...read,
		ciphertext: crypto.getRandomValues(new Uint8Array(read.ciphertext!.length)),
	};
	// While Claude answers the new sign-in's code, an earlier release writes another connection over
	// the row at the same time, leaving the account and its binding as they were.
	signIn.claude.control.beforeAnswer = async () => {
		signIn.claude.control.beforeAnswer = async () => {};
		let { lineage: _, ...plainRow } = rewritten;
		await signIn.storage.aiCredentials.put(signIn.lease, plainRow);
	};
	let started = new URL(signIn.credentials.startSignIn("U_mona", "claude").url);
	let outcome = await signIn.credentials.completeSignIn(
		"U_mona",
		"claude",
		`claude-code#${started.searchParams.get("state")}`,
	).catch((err: { status?: number }) => err.status);
	expect(outcome).toBe(409);
	expect((await signIn.stored()).ciphertext).toEqual(rewritten.ciphertext);
});

it("a move reseals only what is under a retiring form, and only while the value the job listed is still there", async () => {
	let signIn = await signedIn();
	// Renewed under key version 2: its tokens are sealed under it, its secret still under version 1.
	signIn.state.current = V2;
	signIn.due();
	await signIn.use();
	let read = await signIn.stored();
	let retiring = [`kv:${KEY}/${V1}`];
	expect([credentialForm(read.ciphertext!), credentialForm(read.tokens!)])
		.toEqual([retiring[0], `kv:${KEY}/${V2}`]);
	// Listed by the job before a write since: nothing moves.
	expect(
		await signIn.credentials.moveStored("U_mona", "claude", {
			column: "ciphertext",
			bytes: crypto.getRandomValues(new Uint8Array(8)),
		}, retiring),
	).toBe("lost");
	expect(
		await signIn.credentials.moveStored(
			"U_mona",
			"claude",
			{ column: "ciphertext", bytes: read.ciphertext! },
			retiring,
		),
	).toBe("moved");
	let moved = await signIn.stored();
	expect(credentialForm(moved.ciphertext!)).toBe(`kv:${KEY}/${V2}`);
	expect(moved.tokens).toEqual(read.tokens);
	expect([accountOf(ACCOUNT_KEY, moved), bindingVerifies(ACCOUNT_KEY, moved)])
		.toEqual([accountOf(ACCOUNT_KEY, read), true]);
	// Nothing of it is under a retiring form any more.
	expect(
		await signIn.credentials.moveStored(
			"U_mona",
			"claude",
			{ column: "ciphertext", bytes: moved.ciphertext! },
			retiring,
		),
	).toBe("lost");
});

it("a move binds a pair whose binding doesn't verify as no pair, though its row says bound", async () => {
	let signIn = await signedIn();
	let read = await signIn.stored();
	expect(read.tokensBound).toBe(true);
	await signIn.storage.aiCredentials.put(signIn.lease, {
		...read,
		accountMac: crypto.getRandomValues(new Uint8Array(32)),
	});
	let edited = await signIn.stored();
	let account = accountOf(ACCOUNT_KEY, edited);
	signIn.state.current = V2;
	expect(await signIn.credentials.moveStored("U_mona", "claude")).toBe("moved");
	let moved = await signIn.stored();
	expect([moved.account, bindingVerifies(ACCOUNT_KEY, moved), moved.tokensBound])
		.toEqual([account, true, false]);
});

it("a row written before connections were bound keeps the account its bytes gave it across a move, bound to it, never as a pair", async () => {
	let signIn = await signedIn();
	let { account: _, accountMac: __, tokensBound: ___, ...legacy } = await signIn.stored();
	await signIn.storage.aiCredentials.put(signIn.lease, legacy);
	let read = await signIn.stored();
	let account = accountOf(ACCOUNT_KEY, read);
	expect(bindingVerifies(ACCOUNT_KEY, read)).toBe(false);
	signIn.state.current = V2;
	expect(await signIn.credentials.moveStored("U_mona", "claude")).toBe("moved");
	let moved = await signIn.stored();
	expect([moved.account, bindingVerifies(ACCOUNT_KEY, moved), moved.tokensBound])
		.toEqual([account, true, false]);
	expect(accountOf(ACCOUNT_KEY, moved)).toBe(account);
});

it("an account edited in storage is never taken: the row names the account its sealed bytes give", async () => {
	let signIn = await signedIn();
	let read = await signIn.stored();
	await signIn.storage.aiCredentials.put(signIn.lease, { ...read, account: "someone-else" });
	let edited = await signIn.stored();
	expect(bindingVerifies(ACCOUNT_KEY, edited)).toBe(false);
	expect(accountOf(ACCOUNT_KEY, edited)).not.toBe("someone-else");
	expect(accountOf(ACCOUNT_KEY, edited)).not.toBe(accountOf(ACCOUNT_KEY, read));
});

it("a value that doesn't open under its row's own AAD is never moved", async () => {
	let signIn = await signedIn();
	let read = await signIn.stored();
	// Another person's sealed secret, copied into Mona's row.
	await signIn.storage.users.put({
		id: "U_other",
		login: "other",
		avatarUrl: "avatar",
		now: read.updatedAt,
	});
	await signIn.storage.aiCredentials.put(signIn.lease, { ...read, userId: "U_other" });
	let theirs = (await signIn.storage.aiCredentials.get("U_other", "claude"))!;
	expect(await signIn.credentials.moveStored("U_other", "claude")).toBe("unopenable");
	expect(await signIn.storage.aiCredentials.get("U_other", "claude")).toEqual(theirs);
});
