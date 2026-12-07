import { afterEach, expect, it, spyOn } from "bun:test";

import { keyVaultKeyId } from "../azure/key-vault";
import { HELD_AT_MOST, KeyVaultHold } from "../auth/key-vault-hold";
import { testLease } from "../storage/contract-support";
import { credentialForm } from "../storage/credential-forms";
import { MemoryStorage } from "../storage/memory/adapter";
import { storedMachineMay } from "../testing/machine-may";
import { AiCredentials } from "./credentials";

import type { CredentialVault } from "../auth/sealing";

const KEY = "https://chopin.vault.azure.net/keys/credentials";
const V1 = "11111111111111111111111111111111";
const V2 = "22222222222222222222222222222222";
const RETIRED = `kv:${KEY}/${V1}`;

let servers: Array<{ stop: (force: boolean) => void }> = [];
afterEach(() => {
	for (let server of servers) server.stop(true);
	servers = [];
});

/** A Key Vault key with versions: a new key is wrapped with `current`; nothing answers unless `up`. */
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

/** Claude's token endpoint: each answer a new pair, after `beforeAnswer` runs. */
function claudeTokens() {
	let issued = 0;
	let control = {
		beforeAnswer: async () => {},
		status: 200,
	};
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch() {
			await control.beforeAnswer();
			if (control.status !== 200) {
				return Response.json({ error: "invalid_grant" }, { status: control.status });
			}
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

it("an AI sign-in renewed while its form is retired and Key Vault doesn't answer is held, then stored under the newest version, which settles its custody record", async () => {
	let now = new Date("2026-10-09T12:00:00.000Z");
	let storage = new MemoryStorage();
	await storage.users.put({ id: "U_mona", login: "mona", avatarUrl: "avatar", now });
	let lease = await testLease(storage);
	let { key, state } = versionedKeys();
	let claude = claudeTokens();
	let waiting: (() => void)[] = [];
	let hold = new KeyVaultHold({
		wait: () => new Promise<void>(resolve => waiting.push(resolve)),
		log: () => {},
	});
	let step = async () => {
		for (let tries = 0; waiting.length === 0 && tries < 100; tries++) await Bun.sleep(1);
		waiting.shift()?.();
		await Bun.sleep(20);
	};
	let credentials = new AiCredentials({
		storage,
		machineMay: storedMachineMay(storage.machines),
		key: new Uint8Array(32).fill(5),
		vault: { key, seal: "key-vault" },
		origin: "https://chopin.test",
		clock: () => now,
		githubToken: async () => undefined,
		copilotToken: async () => undefined,
		signIns: { claude: { token: claude.url } },
		lease: () => lease,
		hold,
	});
	let started = new URL(credentials.startSignIn("U_mona", "claude").url);
	await credentials.completeSignIn(
		"U_mona",
		"claude",
		`claude-code#${started.searchParams.get("state")}`,
	);
	expect(await storage.credentialForms.custody()).toEqual([]);

	// Past its access token's end, it is renewed; while Claude is asked, the operator adds a key
	// version, retires the one this renewal was prepared under, and Key Vault stops answering.
	now = new Date(now.getTime() + 2 * 60 * 60_000);
	claude.control.beforeAnswer = async () => {
		claude.control.beforeAnswer = async () => {};
		state.current = V2;
		await storage.credentialForms.retire(RETIRED);
		await storage.credentialForms.fence(RETIRED);
		state.up = false;
	};
	let claudeAccount = async () =>
		(await credentials.list("U_mona")).find(account => account.provider === "claude");
	expect((await claudeAccount())?.unchecked).toBeUndefined();
	expect(hold.status().count).toBe(1);
	let held = await storage.credentialForms.census(RETIRED);
	expect(held.custody.map(record => [record.kind, record.row])).toEqual([
		["ai-renewal", "U_mona\nclaude"],
	]);
	state.up = true;
	await step();
	expect(hold.status().count).toBe(0);
	let stored = await storage.aiCredentials.get("U_mona", "claude");
	expect(credentialForm(stored!.tokens!)).toBe(`kv:${KEY}/${V2}`);
	let census = await storage.credentialForms.census(RETIRED);
	expect(census.custody).toEqual([]);
	// What the sign-in connected with stays sealed as it was until it is moved.
	expect(census.sealed.map(count => count.column)).toEqual(["ai_credentials.ciphertext"]);
});

it("an AI sign-in's custody record goes where the provider refuses its code, and stands as unknown where the provider failed", async () => {
	let now = new Date("2026-10-09T12:00:00.000Z");
	let storage = new MemoryStorage();
	await storage.users.put({ id: "U_mona", login: "mona", avatarUrl: "avatar", now });
	let lease = await testLease(storage);
	let { key } = versionedKeys();
	let claude = claudeTokens();
	let credentials = new AiCredentials({
		storage,
		machineMay: storedMachineMay(storage.machines),
		key: new Uint8Array(32).fill(5),
		vault: { key, seal: "key-vault" },
		origin: "https://chopin.test",
		clock: () => now,
		githubToken: async () => undefined,
		copilotToken: async () => undefined,
		signIns: { claude: { token: claude.url } },
		lease: () => lease,
	});
	let finish = async () => {
		let started = new URL(credentials.startSignIn("U_mona", "claude").url);
		return credentials.completeSignIn(
			"U_mona",
			"claude",
			`claude-code#${started.searchParams.get("state")}`,
		).catch(err => err);
	};
	claude.control.status = 400;
	await finish();
	await Bun.sleep(5);
	expect(await storage.credentialForms.custody()).toEqual([]);
	claude.control.status = 503;
	await finish();
	// A redirect says nothing of what it gave either.
	claude.control.status = 302;
	await finish();
	await Bun.sleep(5);
	let custody = await storage.credentialForms.custody();
	expect(custody.map(record => [record.kind, record.unknownAt instanceof Date])).toEqual([
		["ai-sign-in", true],
		["ai-sign-in", true],
	]);
});

it("an AI renewal storage couldn't take yet keeps its place under the hold's bound until it is saved", async () => {
	let now = new Date("2026-10-09T12:00:00.000Z");
	let storage = new MemoryStorage();
	await storage.users.put({ id: "U_mona", login: "mona", avatarUrl: "avatar", now });
	let lease = await testLease(storage);
	let { key } = versionedKeys();
	let claude = claudeTokens();
	let hold = new KeyVaultHold({ log: () => {} });
	let credentials = new AiCredentials({
		storage,
		machineMay: storedMachineMay(storage.machines),
		key: new Uint8Array(32).fill(5),
		vault: { key, seal: "key-vault" },
		origin: "https://chopin.test",
		clock: () => now,
		githubToken: async () => undefined,
		copilotToken: async () => undefined,
		signIns: { claude: { token: claude.url } },
		lease: () => lease,
		hold,
	});
	let started = new URL(credentials.startSignIn("U_mona", "claude").url);
	await credentials.completeSignIn(
		"U_mona",
		"claude",
		`claude-code#${started.searchParams.get("state")}`,
	);
	// Every place but one is taken by renewals under way elsewhere.
	let others = Array.from({ length: HELD_AT_MOST - 1 }, () => hold.admit(60_000)!);
	now = new Date(now.getTime() + 2 * 60 * 60_000);
	let refreshed = storage.aiCredentials.refreshed.bind(storage.aiCredentials);
	storage.aiCredentials.refreshed = async () => {
		throw new Error("database unavailable");
	};
	let warn = spyOn(console, "warn").mockImplementation(() => {});
	try {
		await credentials.list("U_mona");
		// Renewed, and kept for the connection until storage takes it: it keeps its place.
		expect(hold.admit(60_000)).toBeUndefined();
		storage.aiCredentials.refreshed = refreshed;
		await credentials.list("U_mona");
		let freed = hold.admit(60_000);
		expect(freed).toBeDefined();
		freed!.release();
	} finally {
		warn.mockRestore();
		for (let place of others) place.release();
	}
	expect(await storage.credentialForms.custody()).toEqual([]);
});
