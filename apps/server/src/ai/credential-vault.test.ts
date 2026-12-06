import { expect, test } from "bun:test";

import { keyVaultKeyId } from "../azure/key-vault";
import { testLease } from "../storage/contract-support";
import { StorageError } from "../storage/errors";
import { MemoryStorage } from "../storage/memory/adapter";
import { AiCredentials } from "./credentials";
import { Sessions } from "../auth/session";
import { storedMachineMay } from "../testing/machine-may";

import type { CredentialVault } from "../auth/sealing";

/** A Key Vault key that wraps a data key by keeping it, answering only while `up`. */
function heldKeys() {
	let state = { up: true, kept: new Map<string, Uint8Array>() };
	let key: CredentialVault["key"] = {
		id: keyVaultKeyId(
			"https://chopin.vault.azure.net/keys/credentials",
			"CREDENTIAL_KEY_VAULT_KEY",
		),
		wrap: async (_algorithm, dataKey) => {
			if (!state.up) throw new Error("Key Vault refused");
			let handle = crypto.getRandomValues(new Uint8Array(256));
			state.kept.set(Buffer.from(handle).toString("hex"), dataKey.slice());
			return {
				keyId: "https://chopin.vault.azure.net/keys/credentials/0123456789abcdef0123456789abcdef",
				value: handle,
			};
		},
		unwrap: async (_algorithm, wrapped, keyId) => {
			if (!state.up) throw new Error("Key Vault refused");
			return { keyId, value: state.kept.get(Buffer.from(wrapped).toString("hex"))!.slice() };
		},
	};
	return { key, state };
}

test("an AI key sealed under Key Vault reads as connected, and never as unusable while Key Vault can't open it", async () => {
	let now = new Date("2026-11-19T12:00:00.000Z");
	let storage = new MemoryStorage();
	let lease = await testLease(storage);
	let { key, state } = heldKeys();
	/** A server process: each keeps the data keys it unwrapped, so each new one asks Key Vault. */
	let process = () =>
		new AiCredentials({
			storage,
			machineMay: storedMachineMay(storage.machines),
			key: new Uint8Array(32).fill(5),
			vault: { key, seal: "key-vault" },
			origin: "https://chopin.test",
			clock: () => now,
			githubToken: async () => undefined,
			copilotToken: async () => undefined,
			fetch: (async () => Response.json({ data: [] })) as unknown as typeof fetch,
			lease: () => lease,
		});
	let credentials = process();
	await storage.users.put({ id: "U_ana", login: "ana", avatarUrl: "avatar", now });
	await credentials.connect("U_ana", "openai", {
		kind: "api-key",
		secret: "sk-ana-openai-0123456789",
	});
	let stored = await storage.aiCredentials.get("U_ana", "openai");
	expect(stored?.ciphertext?.[0]).toBe(2);
	let connected = (await credentials.list("U_ana")).find(account => account.provider === "openai");
	expect(connected).toBeDefined();

	state.up = false;
	let down = await process().list("U_ana").catch(err => err);
	expect(down).toBeInstanceOf(StorageError);
	expect((down as StorageError).failure).toBe("unavailable");
	expect(await storage.aiCredentials.get("U_ana", "openai")).toEqual(stored);

	state.up = true;
	expect((await credentials.list("U_ana")).find(account => account.provider === "openai")).toEqual(
		connected,
	);
});

test("a process waiting to take over unwraps its sign-ins' and their people's AI keys, and opens them with Key Vault down", async () => {
	let now = new Date("2026-11-19T12:00:00.000Z");
	let storage = new MemoryStorage();
	let lease = await testLease(storage);
	let { key, state } = heldKeys();
	let unwraps = 0;
	let unwrap = key.unwrap;
	key.unwrap = async (algorithm, wrapped, keyId) => {
		unwraps++;
		return unwrap(algorithm, wrapped, keyId);
	};
	let persistence = {
		key: new Uint8Array(32).fill(5),
		origin: "https://chopin.test",
		clientId: "app",
	};
	/** A server process, sealing as `seal` says: each keeps only the data keys it unwrapped itself. */
	let process = (seal: "local" | "key-vault") => ({
		sessions: new Sessions(storage, true, () => now, {
			persistence: { ...persistence, vault: { key, seal } },
		}),
		ai: new AiCredentials({
			storage,
			machineMay: storedMachineMay(storage.machines),
			key: persistence.key,
			vault: { key, seal },
			origin: "https://chopin.test",
			clock: () => now,
			githubToken: async () => undefined,
			copilotToken: async () => undefined,
			fetch: (async () => Response.json({ data: [] })) as unknown as typeof fetch,
			lease: () => lease,
		}),
	});
	await storage.users.put({ id: "U_ana", login: "ana", avatarUrl: "avatar", now });
	let writer = process("key-vault");
	await writer.ai.connect("U_ana", "openai", {
		kind: "api-key",
		secret: "sk-ana-openai-0123456789",
	});
	await writer.sessions.issue("U_ana", {
		accessToken: "ghu_ana",
		accessExpiresIn: 28_800,
		refreshToken: "ghr_ana",
		refreshExpiresIn: 15_897_600,
	});
	// In standby: the next process unwraps their keys, and opens nothing.
	let next = process("key-vault");
	unwraps = 0;
	await next.ai.warm(await next.sessions.warm());
	expect(unwraps).toBe(2);
	// Key Vault goes down as it takes over: what it opens, it opens without asking.
	state.up = false;
	expect(await next.sessions.restoreSealed()).toBe(1);
	expect((await next.ai.list("U_ana")).map(account => account.provider)).toContain("openai");
	expect(unwraps).toBe(2);
});

test("a process waiting to take over asks Key Vault nothing for credentials sealed without it", async () => {
	let now = new Date("2026-11-19T12:00:00.000Z");
	let storage = new MemoryStorage();
	let lease = await testLease(storage);
	let { key } = heldKeys();
	let asked = 0;
	key.unwrap = async () => {
		asked++;
		throw new Error("not asked");
	};
	let persistence = {
		key: new Uint8Array(32).fill(5),
		origin: "https://chopin.test",
		clientId: "app",
	};
	let sessions = new Sessions(storage, true, () => now, {
		persistence: { ...persistence, vault: { key, seal: "local" } },
	});
	let ai = new AiCredentials({
		storage,
		machineMay: storedMachineMay(storage.machines),
		key: persistence.key,
		vault: { key, seal: "local" },
		origin: "https://chopin.test",
		clock: () => now,
		githubToken: async () => undefined,
		copilotToken: async () => undefined,
		fetch: (async () => Response.json({ data: [] })) as unknown as typeof fetch,
		lease: () => lease,
	});
	await storage.users.put({ id: "U_ana", login: "ana", avatarUrl: "avatar", now });
	await ai.connect("U_ana", "openai", { kind: "api-key", secret: "sk-ana-openai-0123456789" });
	await sessions.issue("U_ana", {
		accessToken: "ghu_ana",
		accessExpiresIn: 28_800,
		refreshToken: "ghr_ana",
		refreshExpiresIn: 15_897_600,
	});
	expect(await sessions.warm()).toEqual(["U_ana"]);
	await ai.warm(["U_ana"]);
	expect(asked).toBe(0);
});
