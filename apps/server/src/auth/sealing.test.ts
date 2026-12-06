import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { constants, generateKeyPairSync, privateDecrypt, publicEncrypt } from "node:crypto";

import { KeyVaultKey, keyVaultKeyId } from "../azure/key-vault";
import { StorageError } from "../storage/errors";
import {
	CredentialKeyUnavailable,
	CredentialSealer,
	decrypted,
	encrypted,
	imported,
} from "./sealing";

import type { CredentialVault } from "./sealing";

const KEY = "https://chopin-test.vault.azure.net/keys/credentials";
const V1 = "0123456789abcdef0123456789abcdef";
const V2 = "fedcba9876543210fedcba9876543210";
const CONTEXT = "chopin:test-credential:v1";

/**
 * A Key Vault holding one RSA key with versions, answering wrapkey and unwrapkey as Azure does: a
 * new key is wrapped with the current version, and a wrapped one unwrapped with the version named.
 */
function vault() {
	let versions = new Map(
		[V1, V2].map(version => [version, generateKeyPairSync("rsa", { modulusLength: 2048 })]),
	);
	let state = { current: V1, up: true, calls: [] as string[] };
	let fetch = async (input: string | URL | Request, init?: RequestInit) => {
		let url = new URL(String(input));
		let body = JSON.parse(String(init!.body)) as { alg: string; value: string };
		let [, , name, version, operation] = url.pathname.split("/");
		let used = operation ? version! : state.current;
		state.calls.push(`${url.hostname} ${operation ?? version} ${used}`);
		if (!state.up) return Response.json({ error: { code: "Forbidden" } }, { status: 403 });
		let pair = versions.get(used)!;
		let value = Buffer.from(body.value, "base64url");
		let padding = { padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" };
		let answer = (operation ?? version) === "wrapkey"
			? publicEncrypt({ key: pair.publicKey, ...padding }, value)
			: privateDecrypt({ key: pair.privateKey, ...padding }, value);
		return Response.json({
			kid: `${KEY.replace("/credentials", `/${name}`)}/${used}`,
			value: answer.toString("base64url"),
		});
	};
	let key = new KeyVaultKey(keyVaultKeyId(KEY, "CREDENTIAL_KEY_VAULT_KEY"), async () => "token", {
		fetch,
		wait: async () => {},
	});
	/** A wrapped data key opened outside Chopin, to see what was wrapped. */
	let unwrapped = (wrapped: Uint8Array, version: string) =>
		privateDecrypt(
			{
				key: versions.get(version)!.privateKey,
				padding: constants.RSA_PKCS1_OAEP_PADDING,
				oaepHash: "sha256",
			},
			wrapped,
		);
	return { key, state, unwrapped };
}

function local() {
	return imported(new Uint8Array(32).fill(7));
}

/** A version-2 envelope's key ID, wrapped data key and nonce, read as the format says. */
function parts(envelope: Uint8Array) {
	let view = new DataView(envelope.buffer, envelope.byteOffset);
	let idLength = view.getUint16(1);
	let wrappedLength = view.getUint16(3 + idLength);
	let wrappedAt = 5 + idLength;
	return {
		keyId: new TextDecoder().decode(envelope.subarray(3, 3 + idLength)),
		wrapped: envelope.slice(wrappedAt, wrappedAt + wrappedLength),
		nonce: Buffer.from(envelope.slice(wrappedAt + wrappedLength, wrappedAt + wrappedLength + 12))
			.toString("hex"),
	};
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
	try {
		await promise;
	} catch (err) {
		return err;
	}
	throw new Error("expected a failure");
}

let errors: ReturnType<typeof spyOn<typeof console, "error">>;
beforeEach(() => {
	errors = spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => errors.mockRestore());

describe("stored credentials sealed without Key Vault", () => {
	it("seal as before, byte for byte in format, and never call Key Vault, with or without CREDENTIAL_SEAL=local", async () => {
		let { key, state } = vault();
		for (
			let sealer of [
				new CredentialSealer(local(), CONTEXT),
				new CredentialSealer(local(), CONTEXT, { key, seal: "local" }),
			]
		) {
			let sealed = await sealer.seal("row-1", { secret: "s3cret" });
			expect(sealed[0]).toBe(1);
			expect(await decrypted(await local(), "row-1", sealed)).toEqual({ secret: "s3cret" });
			let before = await encrypted(await local(), "row-1", { secret: "older" });
			expect(await sealer.open("row-1", before)).toEqual({ secret: "older" });
		}
		expect(state.calls).toEqual([]);
	});
});

describe("stored credentials sealed under Key Vault", () => {
	it("give each credential a data key and a nonce of its own, wrapped by Key Vault, and open it", async () => {
		let { key, state, unwrapped } = vault();
		let sealer = new CredentialSealer(local(), CONTEXT, { key, seal: "key-vault" });
		let envelopes = [];
		for (let index = 0; index < 40; index++) {
			envelopes.push(await sealer.seal(`row-${index}`, { secret: `s3cret-${index}` }));
		}
		let seen = envelopes.map(envelope => parts(envelope));
		expect(envelopes.every(envelope => envelope[0] === 2)).toBe(true);
		expect(new Set(seen.map(part => part.keyId))).toEqual(new Set([`${KEY}/${V1}`]));
		expect(new Set(seen.map(part => part.nonce)).size).toBe(40);
		let dataKeys = new Set(seen.map(part => unwrapped(part.wrapped, V1).toString("hex")));
		expect(dataKeys.size).toBe(40);
		expect([...dataKeys].every(dataKey => dataKey.length === 64)).toBe(true);
		for (let [index, envelope] of envelopes.entries()) {
			expect(Buffer.from(envelope).includes(`s3cret-${index}`)).toBe(false);
			expect(await sealer.open(`row-${index}`, envelope)).toEqual({ secret: `s3cret-${index}` });
		}
		expect(state.calls.filter(call => call.includes("wrapkey") && !call.includes("unwrapkey")))
			.toHaveLength(40);
	});

	it("open a credential only as the kind and the record it was sealed for", async () => {
		let { key } = vault();
		let vaulted: CredentialVault = { key, seal: "key-vault" };
		let sealer = new CredentialSealer(local(), CONTEXT, vaulted);
		let first = await sealer.seal("row-1", { secret: "one" });
		let second = await sealer.seal("row-2", { secret: "two" });
		let refusals = [
			failure(sealer.open("row-2", first)),
			failure(
				new CredentialSealer(local(), "chopin:another-kind:v1", vaulted).open("row-1", first),
			),
		];
		// The first row's payload under the second row's data key.
		let swapped = new Uint8Array(first);
		let a = parts(first);
		let b = parts(second);
		swapped.set(b.wrapped, first.indexOf(a.wrapped[0]!, 5 + a.keyId.length));
		refusals.push(failure(sealer.open("row-1", swapped)));
		for (let refused of await Promise.all(refusals)) {
			expect(refused).toBeInstanceOf(Error);
			expect(refused).not.toBeInstanceOf(CredentialKeyUnavailable);
		}
	});

	it("open credentials sealed under an older key version, and those sealed before Key Vault, whatever new ones are sealed with", async () => {
		let { key, state } = vault();
		let older = await encrypted(await local(), "row-0", { secret: "before" });
		let sealer = new CredentialSealer(local(), CONTEXT, { key, seal: "key-vault" });
		let first = await sealer.seal("row-1", { secret: "one" });
		state.current = V2;
		let second = await sealer.seal("row-2", { secret: "two" });
		expect([parts(first).keyId, parts(second).keyId]).toEqual([`${KEY}/${V1}`, `${KEY}/${V2}`]);
		for (let seal of ["key-vault", "local"] as const) {
			let opener = new CredentialSealer(local(), CONTEXT, { key, seal });
			expect(await opener.open("row-0", older)).toEqual({ secret: "before" });
			expect(await opener.open("row-1", first)).toEqual({ secret: "one" });
			expect(await opener.open("row-2", second)).toEqual({ secret: "two" });
		}
	});

	it("unwrap a credential's data key once while this process keeps it", async () => {
		let { key, state } = vault();
		let sealer = new CredentialSealer(local(), CONTEXT, { key, seal: "key-vault" });
		let sealed = await sealer.seal("row-1", { secret: "one" });
		let opener = new CredentialSealer(local(), CONTEXT, { key, seal: "key-vault" });
		await opener.open("row-1", sealed);
		await failure(opener.open("another-origin", sealed));
		await opener.open("row-1", sealed);
		expect(state.calls.filter(call => call.includes("unwrapkey"))).toHaveLength(1);
	});

	it("fail closed when Key Vault refuses or the key isn't set: nothing is sealed locally instead, and nothing reads as missing", async () => {
		let { key, state } = vault();
		let sealer = new CredentialSealer(local(), CONTEXT, { key, seal: "key-vault" });
		let sealed = await sealer.seal("row-1", { secret: "one" });
		state.up = false;
		let refused = [
			await failure(sealer.seal("row-2", { secret: "two" })),
			await failure(
				new CredentialSealer(local(), CONTEXT, { key, seal: "key-vault" }).open("row-1", sealed),
			),
			await failure(new CredentialSealer(local(), CONTEXT).open("row-1", sealed)),
		];
		for (let err of refused) {
			expect(err).toBeInstanceOf(CredentialKeyUnavailable);
			expect(err).toBeInstanceOf(StorageError);
			expect((err as StorageError).failure).toBe("unavailable");
			expect(String((err as Error).message)).not.toContain("one");
		}
		expect((refused[0] as Error).message).toContain("HTTP 403");
		expect((refused[2] as Error).message).toBe(
			`A stored credential is sealed under the Key Vault key ${KEY}/${V1}, but CREDENTIAL_KEY_VAULT_KEY isn't set. Set it to that key to open it.`,
		);
		// Each kind of credential tells the operator once a minute, naming what to change.
		expect(errors.mock.calls.map(call => String(call[0]).slice(0, 60))).toEqual([
			`[credentials] ${CONTEXT}: Key Vault didn't wrap a new credential's`.slice(0, 60),
			`[credentials] ${CONTEXT}: Key Vault didn't unwrap a stored credent`.slice(0, 60),
			`[credentials] ${CONTEXT}: A stored credential is sealed under the`.slice(0, 60),
		]);
		await failure(sealer.seal("row-3", { secret: "three" }));
		expect(errors.mock.calls).toHaveLength(3);
	});

	it("never asks a vault or key other than its own to unwrap a stored key", async () => {
		let { key, state } = vault();
		let sealer = new CredentialSealer(local(), CONTEXT, { key, seal: "key-vault" });
		let sealed = await sealer.seal("row-1", { secret: "one" });
		let elsewhere = `https://elsewhere.vault.azure.net/keys/credentials/${V1}`;
		let id = new TextEncoder().encode(elsewhere);
		let { keyId } = parts(sealed);
		let moved = new Uint8Array(sealed.length - keyId.length + id.length);
		moved[0] = 2;
		new DataView(moved.buffer).setUint16(1, id.length);
		moved.set(id, 3);
		moved.set(sealed.subarray(3 + keyId.length), 3 + id.length);
		let calls = state.calls.length;
		expect(await failure(sealer.open("row-1", moved))).toBeInstanceOf(CredentialKeyUnavailable);
		expect(state.calls.slice(calls)).toEqual([]);
	});
});
