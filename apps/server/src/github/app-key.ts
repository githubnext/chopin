/**
 * What signs the GitHub App's JWTs, the one use of the App's private key: Azure Key Vault, where the
 * key can only sign and never leaves the vault, or, without a key vault, a key file the server
 * reads at startup.
 */

import { createHash, sign } from "node:crypto";

import type { KeyObject } from "node:crypto";

import { KeyVaultError } from "../azure/key-vault";
import { GitHubAppClient } from "./app";
import { GitHubError } from "./client";

import type { AppCredentials } from "../auth/config";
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
 * Checks a Key Vault key as the server starts, so a mistake stops the start with its fix rather than
 * every request that acts as the App failing later. It signs one JWT with the key and asks GitHub
 * which App it is (`GET /app`): Key Vault must sign, and GitHub must take the JWT as App
 * `credentials.id`'s. Key Vault or GitHub being busy, rate limited, unreachable or cut off midway is
 * logged, and the server starts; the key is used once they answer. A key file was read and checked
 * as the settings loaded, and isn't checked again here.
 */
export async function checkAppKey(
	credentials: AppCredentials | undefined,
	options: {
		log?: (line: string) => void;
		fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
		api?: string;
	} = {},
): Promise<void> {
	if (credentials?.key.where !== "key-vault") return;
	let log = options.log ?? (line => console.error(line));
	let app: { id: string };
	try {
		app = await new GitHubAppClient(credentials, {
			...(options.fetch ? { fetch: options.fetch } : {}),
			...(options.api ? { api: options.api } : {}),
			log: () => {},
		}).app();
	} catch (error) {
		let cause = (error as Error).cause;
		if (cause instanceof KeyVaultError) {
			if (cause.transient) {
				log(`chopin: the GitHub App's key can't be checked now - ${cause.message}`);
				return;
			}
			throw new Error(`GITHUB_APP_KEY_VAULT_KEY can't sign: ${cause.message}`, { cause: error });
		}
		if (
			error instanceof GitHubError && !error.rateLimited
			&& (error.status === 401 || error.status === 403)
		) {
			throw new Error(
				`GitHub doesn't take the key GITHUB_APP_KEY_VAULT_KEY names as GitHub App ${credentials.id}'s `
					+ `(HTTP ${error.status}). Import one of that App's private keys into the vault, or check `
					+ "GITHUB_APP_ID.",
				{ cause: error },
			);
		}
		log(`chopin: GitHub can't confirm the GitHub App's key now - ${(error as Error).message}`);
		return;
	}
	if (app.id !== credentials.id) {
		throw new Error(
			`GITHUB_APP_KEY_VAULT_KEY's key signs as GitHub App ${app.id}, not GITHUB_APP_ID ${credentials.id}.`,
		);
	}
}
