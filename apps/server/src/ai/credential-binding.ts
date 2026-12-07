import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";

import type { AiCredentialRecord } from "../storage/model";

/** What the key account ids, and their bindings, are made with is derived for, from the deployment's own. */
const ACCOUNT_CONTEXT = "chopin:ai-account:v1";
/** How many base64url characters of its HMAC an account id keeps: 132 bits. */
const ACCOUNT_LENGTH = 22;
const BINDING_CONTEXT = "chopin:ai-account-binding:v1";

/** The key account ids and their bindings are made with, from the deployment's key. */
export function aiAccountKey(deploymentKey: Uint8Array): Uint8Array {
	return new Uint8Array(hkdfSync("sha256", deploymentKey, "", ACCOUNT_CONTEXT, 32));
}

/** `identity` as an account id: an HMAC under `key`, cut to `ACCOUNT_LENGTH` base64url characters. */
export function accountHash(key: Uint8Array, identity: string): string {
	return createHmac("sha256", key).update(identity).digest("base64url").slice(0, ACCOUNT_LENGTH);
}

/**
 * The connection a credential written before connections were bound is, across its sign-in's
 * refreshes: its person, provider, when it was connected and its sealed secret's bytes.
 */
function legacyConnection(record: AiCredentialRecord): string {
	return `${record.userId}\n${record.provider}\n${record.updatedAt.getTime()}\n${
		record.ciphertext ? Buffer.from(record.ciphertext).toString("hex") : ""
	}`;
}

/** A new connection's account id: of its person, provider and time, and a nonce of its own. */
export function newAccount(key: Uint8Array, userId: string, provider: string, at: Date): string {
	return accountHash(
		key,
		`${userId}\n${provider}\n${at.getTime()}\n${randomBytes(32).toString("hex")}`,
	);
}

function digest(value: Uint8Array | undefined): string {
	return createHash("sha256").update(value ?? new Uint8Array()).digest("hex");
}

/**
 * The binding of `account` to a row's person, provider, sealed values and `tokensBound`, under `key`:
 * what `account_mac` holds where `account` is the row's identity.
 */
export function accountMac(
	key: Uint8Array,
	row: Pick<AiCredentialRecord, "userId" | "provider" | "ciphertext" | "tokens" | "tokensBound"> & {
		account: string;
	},
): Uint8Array {
	return new Uint8Array(
		createHmac("sha256", key).update(
			[
				BINDING_CONTEXT,
				row.userId,
				row.provider,
				row.account,
				digest(row.ciphertext),
				digest(row.tokens),
				row.tokensBound ? "bound" : "unbound",
			].join("\n"),
		).digest(),
	);
}

/** Whether `record`'s `account` is its identity: its binding verifies over the row as it is. */
export function bindingVerifies(key: Uint8Array, record: AiCredentialRecord): boolean {
	if (!record.account || !record.accountMac) return false;
	let expected = accountMac(key, { ...record, account: record.account });
	return expected.length === record.accountMac.length
		&& timingSafeEqual(expected, record.accountMac);
}

/**
 * The id of the connection `record` is, which a launch's grant names (`AiLaunchGrant.account`): its
 * `account` where its binding verifies; otherwise, as for a row written before connections were
 * bound or one a database write changed since, an HMAC of its person, provider, time and sealed
 * secret. GitHub Copilot through the person's GitHub sign-in is one account however its row was saved,
 * since a Chopin user is one GitHub account. Nothing of the credential can be read from it.
 */
export function accountOf(key: Uint8Array, record: AiCredentialRecord): string {
	if (record.kind === "github-sign-in") {
		return accountHash(key, `${record.userId}\n${record.provider}\ngithub-sign-in`);
	}
	if (bindingVerifies(key, record)) return record.account!;
	return accountHash(key, legacyConnection(record));
}

/** `record` bound to a new account of its own, as a connection made now is. */
export function withNewAccount(key: Uint8Array, record: AiCredentialRecord): AiCredentialRecord {
	let account = newAccount(key, record.userId, record.provider, record.updatedAt);
	let next = { ...record, account, tokensBound: true };
	return { ...next, accountMac: accountMac(key, next) };
}
