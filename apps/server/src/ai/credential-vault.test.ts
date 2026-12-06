import { expect, test } from "bun:test";

import { keyVaultKeyId } from "../azure/key-vault";
import { testLease } from "../storage/contract-support";
import { StorageError } from "../storage/errors";
import { MemoryStorage } from "../storage/memory/adapter";
import { AiCredentials } from "./credentials";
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
