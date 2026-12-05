import { describe, expect, test } from "bun:test";
import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import {
	canonicalJson,
	SIGNED_OBJECT_DOMAIN,
	type SignedEnvelope,
	SignedObjectRefused,
	type SignedPurpose,
	signer,
	trustedKeys,
	verifySigned,
} from "./pool-signed";
import published from "./pool-signed.vectors.json";

/** The vectors file as the format describes it. */
type Vectors = {
	signingKey: { privateKeyPkcs8Pem: string; publicKey: string; keyId: string };
	otherKey: { privateKeyPkcs8Pem: string; publicKey: string; keyId: string };
	now: number;
	valid: Array<{
		purpose: SignedPurpose;
		expiresAt: number;
		fields: Record<string, string | number>;
		canonicalPayload: string;
		envelope: SignedEnvelope;
	}>;
	refused: Array<{ why: string; purpose: SignedPurpose; envelope: unknown; now?: number }>;
};
let vectors = published as unknown as Vectors;

let freshPem = () =>
	generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();

/** The reason `verifySigned` refuses with, or undefined when it accepts. */
function refusal(...args: Parameters<typeof verifySigned>) {
	try {
		verifySigned(...args);
		return undefined;
	} catch (error) {
		if (error instanceof SignedObjectRefused) return error.reason;
		throw error;
	}
}

describe("canonical JSON", () => {
	test("sorts keys at every level, leaves arrays in order, and adds no whitespace", () => {
		expect(canonicalJson({ b: 1, a: { d: [3, 1], c: "x" }, e: null, f: true })).toBe(
			'{"a":{"c":"x","d":[3,1]},"b":1,"e":null,"f":true}',
		);
	});

	test("refuses a float, an unsafe integer and undefined, which two implementations could write differently", () => {
		expect(() => canonicalJson({ a: 1.5 })).toThrow(TypeError);
		expect(() => canonicalJson({ a: 2 ** 53 })).toThrow(TypeError);
		expect(() => canonicalJson({ a: undefined } as never)).toThrow(TypeError);
	});
});

describe("signed objects", () => {
	test("a trusted key's object verifies for its purpose until it expires, and yields its fields", () => {
		let key = signer(freshPem());
		let envelope = key.sign("record", 2_000, { document: "doc-1", generation: 3 });
		let trusted = trustedKeys([key.publicKey]);
		expect(verifySigned(envelope, trusted, "record", 1_999)).toEqual({
			purpose: "record",
			expiresAt: 2_000,
			fields: { document: "doc-1", generation: 3 },
		});
		expect(verifySigned(JSON.stringify(envelope), trusted, "record", 1_999).fields.generation).toBe(
			3,
		);
		expect(refusal(envelope, trusted, "record", 2_000)).toBe("expired");
	});

	test("an object is good for its one purpose only", () => {
		let key = signer(freshPem());
		let trusted = trustedKeys([key.publicKey]);
		let purposes: SignedPurpose[] = [
			"pair",
			"register-key",
			"record",
			"builder-lease",
			"checkpoint",
			"base",
		];
		for (let signed of purposes) {
			let envelope = key.sign(signed, 2_000, {});
			for (let asked of purposes) {
				expect(refusal(envelope, trusted, asked, 1_000)).toBe(
					asked === signed ? undefined : "wrong-purpose",
				);
			}
		}
	});

	test("a payload changed after signing, an untrusted key and a malformed envelope are refused, before any field is read", () => {
		let key = signer(freshPem());
		let other = signer(freshPem());
		let trusted = trustedKeys([key.publicKey]);
		let envelope = key.sign("record", 2_000, { generation: 3 });
		let changed: SignedEnvelope = {
			...envelope,
			payload: Buffer.from(
				Buffer.from(envelope.payload, "base64url").toString().replace(
					'"generation":3',
					'"generation":4',
				),
			).toString("base64url"),
		};
		expect(refusal(changed, trusted, "record", 1_000)).toBe("bad-signature");
		expect(refusal(other.sign("record", 2_000, { generation: 3 }), trusted, "record", 1_000)).toBe(
			"unknown-key",
		);
		// A key ID that names a trusted key but a signature by another is a bad signature, not a match by name.
		expect(
			refusal({ ...other.sign("record", 2_000, {}), keyId: key.keyId }, trusted, "record", 1_000),
		).toBe(
			"bad-signature",
		);
		for (
			let bad of [null, [], "not json", { ...envelope, v: 2 }, { ...envelope, extra: 1 }, {
				...envelope,
				payload: "+/",
			}]
		) {
			expect(refusal(bad, trusted, "record", 1_000)).toBe("malformed");
		}
		expect(refusal("x".repeat(20_000), trusted, "record", 1_000)).toBe("too-large");
	});

	test("an object has one accepted envelope: any other encoding of the same bytes is refused as malformed", () => {
		let key = signer(freshPem());
		let trusted = trustedKeys([key.publicKey]);
		let envelope = key.sign("pair", 2_000, { nonce: "n1" });
		expect(refusal(envelope, trusted, "pair", 1_000)).toBeUndefined();
		let alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
		let lastSwapped = (text: string) =>
			text.slice(0, -1) + alphabet[alphabet.indexOf(text.at(-1) ?? "A") ^ 1];
		for (
			let other of [
				{ ...envelope, payload: `${envelope.payload}A` },
				{ ...envelope, signature: `${envelope.signature}Q` },
				{ ...envelope, signature: lastSwapped(envelope.signature) },
				{ ...envelope, payload: `${envelope.payload}==` },
				{ ...envelope, signature: envelope.signature.slice(0, -4) },
			]
		) {
			expect(refusal(other, trusted, "pair", 1_000)).toBe("malformed");
		}
	});

	test("a payload that isn't canonical JSON is refused as malformed, even when a trusted key signed it", () => {
		let pem = freshPem();
		let key = signer(pem);
		let trusted = trustedKeys([key.publicKey]);
		let signRaw = (text: string): SignedEnvelope => {
			let payload = Buffer.from(text, "utf8");
			let signature = sign(
				null,
				Buffer.concat([Buffer.from(SIGNED_OBJECT_DOMAIN, "utf8"), payload]),
				createPrivateKey(pem),
			);
			return {
				v: 1,
				keyId: key.keyId,
				payload: payload.toString("base64url"),
				signature: signature.toString("base64url"),
			};
		};
		expect(
			refusal(signRaw('{"expiresAt":2000,"nonce":"n1","purpose":"pair"}'), trusted, "pair", 1_000),
		).toBeUndefined();
		for (
			let text of [
				'{"expiresAt":2000, "nonce":"n1","purpose":"pair"}',
				'{"nonce":"n1","expiresAt":2000,"purpose":"pair"}',
				'{"expiresAt":2000,"nonce":"n2","nonce":"n1","purpose":"pair"}',
				'{"expiresAt":2000.0,"nonce":"n1","purpose":"pair"}',
				'{"expiresAt":2e3,"nonce":"n1","purpose":"pair"}',
				' {"expiresAt":2000,"nonce":"n1","purpose":"pair"}',
				'{"expiresAt":2000,"nonce":"\\u006e1","purpose":"pair"}',
				'{"expiresAt":2000,"n":1.5,"nonce":"n1","purpose":"pair"}',
			]
		) {
			expect(refusal(signRaw(text), trusted, "pair", 1_000)).toBe("malformed");
		}
	});

	test("purpose and expiry belong to the envelope, so a field can't set them", () => {
		let key = signer(freshPem());
		expect(() => key.sign("record", 2_000, { purpose: "builder-lease" })).toThrow(TypeError);
		expect(() => key.sign("record", 2_000, { expiresAt: 9_999 })).toThrow(TypeError);
	});

	test("a key is rotated by trusting both: the old key's objects verify until they expire, and not once it's dropped", () => {
		let old = signer(freshPem());
		let next = signer(freshPem());
		let before = old.sign("record", 5_000, { generation: 1 });
		let after = next.sign("record", 5_000, { generation: 2 });
		let both = trustedKeys([old.publicKey, next.publicKey]);
		expect(verifySigned(before, both, "record", 4_000).fields.generation).toBe(1);
		expect(verifySigned(after, both, "record", 4_000).fields.generation).toBe(2);
		expect(refusal(before, both, "record", 5_000)).toBe("expired");
		let nextOnly = trustedKeys([next.publicKey]);
		expect(refusal(before, nextOnly, "record", 4_000)).toBe("unknown-key");
	});
});

describe("the published test vectors", () => {
	let trusted = trustedKeys([vectors.signingKey.publicKey]);

	test("the vectors' keys have the IDs they say", () => {
		expect(signer(vectors.signingKey.privateKeyPkcs8Pem).keyId).toBe(vectors.signingKey.keyId);
		expect(signer(vectors.otherKey.privateKeyPkcs8Pem).keyId).toBe(vectors.otherKey.keyId);
	});

	test("each valid vector is signed byte for byte as published, and verifies to its fields", () => {
		let key = signer(vectors.signingKey.privateKeyPkcs8Pem);
		for (let vector of vectors.valid) {
			let purpose = vector.purpose;
			let envelope = key.sign(purpose, vector.expiresAt, vector.fields);
			expect(envelope).toEqual(vector.envelope);
			expect(Buffer.from(envelope.payload, "base64url").toString()).toBe(vector.canonicalPayload);
			expect(verifySigned(vector.envelope, trusted, purpose, vectors.now)).toEqual({
				purpose,
				expiresAt: vector.expiresAt,
				fields: vector.fields,
			});
		}
	});

	test("each refused vector is refused for the reason it names", () => {
		for (let vector of vectors.refused) {
			expect(refusal(vector.envelope, trusted, vector.purpose, vector.now ?? vectors.now)).toBe(
				vector.why as ReturnType<typeof refusal>,
			);
		}
	});
});
