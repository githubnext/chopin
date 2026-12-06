import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
	constants,
	generateKeyPairSync,
	hkdfSync,
	privateDecrypt,
	publicEncrypt,
} from "node:crypto";

import { KeyVaultError, KeyVaultKey, keyVaultKeyId } from "../azure/key-vault";
import { credentialForm } from "../storage/credential-forms";
import { StorageError } from "../storage/errors";
import {
	CredentialKeyUnavailable,
	CredentialSealer,
	decrypted,
	encrypted,
	imported,
	UNWRAPPED_FOR_MS,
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
	let state = {
		current: V1,
		up: true,
		busy: false,
		short: false,
		elsewhere: false,
		calls: [] as string[],
	};
	let fetch = async (input: string | URL | Request, init?: RequestInit) => {
		let url = new URL(String(input));
		let body = JSON.parse(String(init!.body)) as { alg: string; value: string };
		let [, , name, version, operation] = url.pathname.split("/");
		let used = operation ? version! : state.current;
		state.calls.push(`${url.hostname} ${operation ?? version} ${used}`);
		if (!state.up) return Response.json({ error: { code: "Forbidden" } }, { status: 403 });
		if (state.busy) return Response.json({ error: { code: "Throttled" } }, { status: 503 });
		// The key allows RSA-OAEP-256 only, as the docs create it.
		if (body.alg !== "RSA-OAEP-256") {
			return Response.json({ error: { code: "BadParameter" } }, { status: 400 });
		}
		let pair = versions.get(used)!;
		let value = Buffer.from(body.value, "base64url");
		let padding = { padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" };
		let answer = (operation ?? version) === "wrapkey"
			? publicEncrypt({ key: pair.publicKey, ...padding }, value)
			: privateDecrypt({ key: pair.privateKey, ...padding }, value);
		if (state.short && operation === "unwrapkey") answer = answer.subarray(0, 3);
		if (state.short && !operation) answer = answer.subarray(0, 100);
		if (state.elsewhere && !operation) {
			return Response.json({
				kid: `https://elsewhere.vault.azure.net/keys/credentials/${used}`,
				value: answer.toString("base64url"),
			});
		}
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
	/** What anyone can do with the key's public half: wrap a data key of their choosing. */
	let wrappedByAnyone = (dataKey: Uint8Array) =>
		new Uint8Array(publicEncrypt(
			{
				key: versions.get(V1)!.publicKey,
				padding: constants.RSA_PKCS1_OAEP_PADDING,
				oaepHash: "sha256",
			},
			dataKey,
		));
	return { key, state, unwrapped, wrappedByAnyone };
}

/** The deployment's SESSION_ENCRYPTION_KEY. */
const SECRET = new Uint8Array(32).fill(7);

/** Today's key for this kind of credential, derived from SECRET as the stores always have. */
function local() {
	return imported(new Uint8Array(hkdfSync("sha256", SECRET, "", CONTEXT, 32)));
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
				new CredentialSealer(SECRET, CONTEXT),
				new CredentialSealer(SECRET, CONTEXT, { key, seal: "local" }),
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
		let sealer = new CredentialSealer(SECRET, CONTEXT, { key, seal: "key-vault" });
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
		let sealer = new CredentialSealer(SECRET, CONTEXT, vaulted);
		let first = await sealer.seal("row-1", { secret: "one" });
		// Another record of the same kind: its own record data no longer matches.
		let elsewhere = await failure(sealer.open("row-2", first));
		expect(elsewhere).toBeInstanceOf(Error);
		expect(elsewhere).not.toBeInstanceOf(StorageError);
		// Another kind of credential: refused as one this deployment didn't seal there.
		let otherKind = await failure(
			new CredentialSealer(SECRET, "chopin:another-kind:v1", vaulted).open("row-1", first),
		);
		expect((otherKind as StorageError).failure).toBe("corrupt");
	});

	it("refuse, before asking Key Vault anything, a credential written by anyone without the deployment's secret", async () => {
		let { key, state, wrappedByAnyone } = vault();
		let sealer = new CredentialSealer(SECRET, CONTEXT, { key, seal: "key-vault" });
		let genuine = await sealer.seal("row-1", { secret: "one" });
		// Made with only Key Vault's public key and the row's data: a chosen data key, wrapped.
		let dataKey = crypto.getRandomValues(new Uint8Array(32));
		let chosen = await imported(dataKey);
		let inner = await encrypted(
			await imported(crypto.getRandomValues(new Uint8Array(32))),
			"row-1",
			{ secret: "mine" },
		);
		let nonce = crypto.getRandomValues(new Uint8Array(12));
		let sealedByAnyone = new Uint8Array(
			await crypto.subtle.encrypt(
				{
					name: "AES-GCM",
					iv: nonce,
					additionalData: new TextEncoder().encode(
						JSON.stringify(["chopin:credential-envelope:v2", CONTEXT]),
					),
				},
				chosen,
				inner.slice().buffer as ArrayBuffer,
			),
		);
		let keyId = new TextEncoder().encode(`${KEY}/${V1}`);
		let wrapped = wrappedByAnyone(dataKey);
		let forged = new Uint8Array(
			1 + 2 + keyId.length + 2 + wrapped.length + 12 + sealedByAnyone.length + 32,
		);
		let view = new DataView(forged.buffer);
		forged[0] = 2;
		view.setUint16(1, keyId.length);
		forged.set(keyId, 3);
		view.setUint16(3 + keyId.length, wrapped.length);
		forged.set(wrapped, 5 + keyId.length);
		forged.set(nonce, 5 + keyId.length + wrapped.length);
		forged.set(sealedByAnyone, 17 + keyId.length + wrapped.length);
		forged.set(crypto.getRandomValues(new Uint8Array(32)), forged.length - 32);
		// A genuine credential with its nonce, its ciphertext or its key ID changed.
		let tampered = [10, 5 + keyId.length + 256 + 3, genuine.length - 40].map(at => {
			let copy = new Uint8Array(genuine);
			copy[at]! ^= 1;
			return copy;
		});
		// Too short to hold a MAC, or with lengths that don't add up.
		let lying = new Uint8Array(genuine);
		new DataView(lying.buffer).setUint16(1, 60_000);
		let malformed = [
			Uint8Array.of(2),
			Uint8Array.of(2, ...new Uint8Array(31)),
			Uint8Array.of(2, ...new Uint8Array(32)),
			lying,
		];
		let calls = state.calls.length;
		for (let envelope of [forged, ...tampered, ...malformed]) {
			let refused = await failure(sealer.open("row-1", envelope));
			expect(refused).toBeInstanceOf(StorageError);
			expect((refused as StorageError).failure).toBe("corrupt");
		}
		expect(state.calls.slice(calls)).toEqual([]);
	});

	it("open credentials sealed under an older key version, and those sealed before Key Vault, whatever new ones are sealed with", async () => {
		let { key, state } = vault();
		let older = await encrypted(await local(), "row-0", { secret: "before" });
		let sealer = new CredentialSealer(SECRET, CONTEXT, { key, seal: "key-vault" });
		let first = await sealer.seal("row-1", { secret: "one" });
		state.current = V2;
		let second = await sealer.seal("row-2", { secret: "two" });
		expect([parts(first).keyId, parts(second).keyId]).toEqual([`${KEY}/${V1}`, `${KEY}/${V2}`]);
		for (let seal of ["key-vault", "local"] as const) {
			let opener = new CredentialSealer(SECRET, CONTEXT, { key, seal });
			expect(await opener.open("row-0", older)).toEqual({ secret: "before" });
			expect(await opener.open("row-1", first)).toEqual({ secret: "one" });
			expect(await opener.open("row-2", second)).toEqual({ secret: "two" });
		}
	});

	it("unwrap a credential's data key once while this process keeps it, and again once it expires", async () => {
		let { key, state } = vault();
		let sealed = await new CredentialSealer(SECRET, CONTEXT, { key, seal: "key-vault" }).seal(
			"row-1",
			{ secret: "one" },
		);
		let now = 1_000_000;
		let opener = new CredentialSealer(SECRET, CONTEXT, { key, seal: "key-vault" }, () => now);
		let unwraps = () => state.calls.filter(call => call.includes("unwrapkey")).length;
		await opener.open("row-1", sealed);
		await failure(opener.open("another-origin", sealed));
		now += UNWRAPPED_FOR_MS - 1;
		await opener.open("row-1", sealed);
		expect(unwraps()).toBe(1);
		now += 1;
		await opener.open("row-1", sealed);
		expect(unwraps()).toBe(2);
		// A version disabled since: a credential no longer opens once its key has expired here.
		now += UNWRAPPED_FOR_MS;
		state.up = false;
		expect(await failure(opener.open("row-1", sealed))).toBeInstanceOf(CredentialKeyUnavailable);
	});

	it("unwrap a key again as a repeated warm-up finds it past half its time, and never a forged one", async () => {
		let { key, state } = vault();
		let sealed = await new CredentialSealer(SECRET, CONTEXT, { key, seal: "key-vault" }).seal(
			"row-1",
			{ secret: "one" },
		);
		let now = 1_000_000;
		let standby = new CredentialSealer(SECRET, CONTEXT, { key, seal: "key-vault" }, () => now);
		let unwraps = () => state.calls.filter(call => call.includes("unwrapkey")).length;
		expect(await standby.warm(sealed)).toBe(true);
		expect(await standby.warm(sealed)).toBe(false);
		expect([unwraps(), standby.kept(sealed)]).toEqual([1, true]);
		// Half the key's time later, Key Vault busy: the warm-up fails, and the kept key still serves.
		now += UNWRAPPED_FOR_MS / 2;
		state.busy = true;
		expect(await failure(standby.warm(sealed))).toBeInstanceOf(CredentialKeyUnavailable);
		expect(standby.kept(sealed)).toBe(true);
		expect(await standby.open("row-1", sealed)).toEqual({ secret: "one" });
		// Answering again, it unwraps it again, so the key lasts past its first time.
		state.busy = false;
		let before = unwraps();
		expect(await standby.warm(sealed)).toBe(true);
		expect(unwraps()).toBe(before + 1);
		now += UNWRAPPED_FOR_MS / 2 + 1;
		state.up = false;
		expect(await standby.open("row-1", sealed)).toEqual({ secret: "one" });
		// Half its time on again, Key Vault refusing, as for a disabled version: the key goes.
		now += UNWRAPPED_FOR_MS / 2;
		expect(await failure(standby.warm(sealed))).toBeInstanceOf(CredentialKeyUnavailable);
		expect(standby.kept(sealed)).toBe(false);
		state.up = true;
		// A credential sealed with SESSION_ENCRYPTION_KEY asks nothing; a forged one is refused first.
		let local = await new CredentialSealer(SECRET, CONTEXT).seal("row-2", { secret: "two" });
		expect(await standby.warm(local)).toBe(false);
		let forged = new Uint8Array(sealed);
		forged[forged.length - 1]! ^= 1;
		let asked = unwraps();
		expect(await failure(standby.warm(forged))).toBeInstanceOf(StorageError);
		expect(unwraps()).toBe(asked);
	});

	it("keep a data key no longer for a clock set back", async () => {
		let { key, state } = vault();
		let sealed = await new CredentialSealer(SECRET, CONTEXT, { key, seal: "key-vault" }).seal(
			"row-1",
			{ secret: "one" },
		);
		let now = 1_000_000;
		let steady = performance.now();
		let ticking = spyOn(performance, "now").mockImplementation(() => steady);
		let opener = new CredentialSealer(SECRET, CONTEXT, { key, seal: "key-vault" }, () => now);
		let unwraps = () => state.calls.filter(call => call.includes("unwrapkey")).length;
		await opener.open("row-1", sealed);
		// The wall clock is set back an hour, and 10 minutes pass.
		now -= 60 * 60_000;
		steady += UNWRAPPED_FOR_MS;
		state.up = false;
		expect(await failure(opener.open("row-1", sealed))).toBeInstanceOf(CredentialKeyUnavailable);
		expect(unwraps()).toBe(2);
		ticking.mockRestore();
	});

	it("wipe each raw data key from memory once Key Vault has wrapped or unwrapped it", async () => {
		let { key } = vault();
		let raw: Uint8Array[] = [];
		let wrap = key.wrap.bind(key);
		let unwrap = key.unwrap.bind(key);
		key.wrap = async (algorithm, dataKey) => {
			raw.push(dataKey);
			return wrap(algorithm, dataKey);
		};
		key.unwrap = async (algorithm, wrapped, keyId) => {
			let opened = await unwrap(algorithm, wrapped, keyId);
			raw.push(opened.value);
			return opened;
		};
		let sealed = await new CredentialSealer(SECRET, CONTEXT, { key, seal: "key-vault" }).seal(
			"row-1",
			{ secret: "one" },
		);
		expect(
			await new CredentialSealer(SECRET, CONTEXT, { key, seal: "key-vault" }).open("row-1", sealed),
		)
			.toEqual({ secret: "one" });
		expect(raw.map(bytes => [bytes.length, bytes.every(byte => byte === 0)])).toEqual([
			[32, true],
			[32, true],
		]);
	});

	it("name the form a prepared seal seals under, as storage reads it from the sealed bytes", async () => {
		let { key, state } = vault();
		let local = await new CredentialSealer(SECRET, CONTEXT, { key, seal: "local" }).prepare();
		expect(local.form).toBe("local");
		expect(credentialForm(await local.seal("row-1", { secret: "one" }))).toBe("local");
		let sealer = new CredentialSealer(SECRET, CONTEXT, { key, seal: "key-vault" });
		let first = await sealer.prepare();
		expect(first.form).toBe(`kv:${KEY}/${V1}`);
		expect(credentialForm(await first.seal("row-1", { secret: "one" }))).toBe(first.form);
		// Prepared again once Key Vault's key has a newer version: sealed under that one.
		state.current = V2;
		let again = await sealer.prepare();
		expect(again.form).toBe(`kv:${KEY}/${V2}`);
		expect(credentialForm(await again.seal("row-1", { secret: "one" }))).toBe(again.form);
	});

	it("make the Key Vault call before sealing, so a prepared seal finishes with Key Vault down", async () => {
		let { key, state } = vault();
		let sealer = new CredentialSealer(SECRET, CONTEXT, { key, seal: "key-vault" });
		let prepared = await sealer.prepare();
		state.up = false;
		let sealed = await prepared.seal("row-1", { secret: "one" });
		expect(await failure(prepared.seal("row-2", { secret: "two" }))).toBeInstanceOf(Error);
		state.up = true;
		expect(await sealer.open("row-1", sealed)).toEqual({ secret: "one" });
		state.up = false;
		expect(await failure(sealer.prepare())).toBeInstanceOf(CredentialKeyUnavailable);
	});

	it("fail closed when Key Vault refuses, answers a wrong key, or the key isn't set: nothing is sealed locally instead, and nothing reads as missing", async () => {
		let { key, state } = vault();
		let sealer = new CredentialSealer(SECRET, CONTEXT, { key, seal: "key-vault" });
		let sealed = await sealer.seal("row-1", { secret: "one" });
		state.short = true;
		let short = await failure(
			new CredentialSealer(SECRET, CONTEXT, { key, seal: "key-vault" }).open("row-1", sealed),
		);
		expect(short).toBeInstanceOf(CredentialKeyUnavailable);
		expect((short as Error).message).toContain("an unwrapped key of 3 bytes");
		// A wrapped key Key Vault answers too short to unwrap later: nothing is sealed.
		let unstorable = await failure(
			new CredentialSealer(SECRET, CONTEXT, { key, seal: "key-vault" }).seal("row-9", {
				secret: "nine",
			}),
		);
		expect(unstorable).toBeInstanceOf(CredentialKeyUnavailable);
		expect((unstorable as Error).message).toContain("100 bytes");
		state.short = false;
		// A wrap answered as another vault's key: nothing is sealed either.
		state.elsewhere = true;
		expect(
			await failure(
				new CredentialSealer(SECRET, CONTEXT, { key, seal: "key-vault" }).seal("row-9", {
					secret: "nine",
				}),
			),
		).toBeInstanceOf(CredentialKeyUnavailable);
		state.elsewhere = false;
		state.short = false;
		state.up = false;
		errors.mockClear();
		let refused = [
			await failure(sealer.seal("row-2", { secret: "two" })),
			await failure(
				new CredentialSealer(SECRET, CONTEXT, { key, seal: "key-vault" }).open("row-1", sealed),
			),
			await failure(new CredentialSealer(SECRET, CONTEXT).open("row-1", sealed)),
		];
		for (let err of refused) {
			expect(err).toBeInstanceOf(CredentialKeyUnavailable);
			expect(err).toBeInstanceOf(StorageError);
			expect((err as StorageError).failure).toBe("unavailable");
			expect(String((err as Error).message)).not.toContain("one");
		}
		expect((refused[0] as Error).message).toContain("HTTP 403");
		// Key Vault's own answer stays with each, for whoever handles it.
		expect([(refused[0] as Error).cause, (refused[1] as Error).cause]).toEqual([
			expect.any(KeyVaultError),
			expect.any(KeyVaultError),
		]);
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
});
