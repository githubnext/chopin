/**
 * What signs the GitHub App's JWTs, the one use of the App's private key: Azure Key Vault, where the
 * key can only sign and never leaves the vault, or, without a key vault, a key file the server
 * reads at startup.
 */

import { createHash, sign } from "node:crypto";

import type { KeyObject } from "node:crypto";

import { KeyVaultError } from "../azure/key-vault";

import type { KeyVaultKey } from "../azure/key-vault";

export type AppKey = {
	/** Where the key lives, for logs and health checks; never the key itself. */
	readonly where: "key-vault" | "file";
	/** An RS256 (RSASSA-PKCS1-v1_5 with SHA-256) signature over `data`. */
	signRs256(data: Uint8Array): Promise<Uint8Array>;
};

/** A key the server holds itself, read from GITHUB_APP_PRIVATE_KEY or its file. */
export function fileAppKey(privateKey: KeyObject): AppKey {
	return {
		where: "file",
		signRs256: async data => new Uint8Array(sign("RSA-SHA256", data, privateKey)),
	};
}

/**
 * A key in Azure Key Vault that the server may only sign with: it sends the SHA-256 of what it
 * signs, never the key or the whole message, and Key Vault signs.
 */
export function keyVaultAppKey(key: Pick<KeyVaultKey, "sign">): AppKey {
	return {
		where: "key-vault",
		signRs256: async data => {
			let digest = new Uint8Array(createHash("sha256").update(data).digest());
			return (await key.sign("RS256", digest)).value;
		},
	};
}

/**
 * Signs once as the server starts, so a key that Key Vault refuses or doesn't have stops the start
 * with its fix, rather than every request that acts as the App failing later. A vault that is busy
 * or unreachable is logged and the server starts: its JWTs are signed when it answers.
 */
export async function checkAppKey(
	key: AppKey | undefined,
	log: (line: string) => void = line => console.error(line),
): Promise<void> {
	if (key?.where !== "key-vault") return;
	try {
		await key.signRs256(Buffer.from("chopin: GitHub App key check"));
	} catch (error) {
		if (error instanceof KeyVaultError && error.transient) {
			log(`chopin: the GitHub App's key can't be checked now - ${error.message}`);
			return;
		}
		throw new Error(`GITHUB_APP_KEY_VAULT_KEY can't sign: ${(error as Error).message}`, {
			cause: error,
		});
	}
}
