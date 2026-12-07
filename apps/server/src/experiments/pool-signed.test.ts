import { describe, expect, test } from "bun:test";
import { createPrivateKey, generateKeyPairSync, sign } from "node:crypto";
import {
	canonicalJson,
	type CanonicalValue,
	MAX_SIGNED_OBJECT_BYTES,
	publicKeyFromRaw,
	SIGNED_OBJECT_DOMAIN,
	type SignedEnvelope,
	SignedObjectRefused,
	type SignedPurpose,
	signer,
	trustedKeys,
	verifyPoolKeyProof,
	verifySigned,
} from "./pool-signed";
import { signingKeyId } from "../auth/signing-keys";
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
		/** How a helper's attach-disk takes a record's fields: `malformed` refuses them though the signature verifies. */
		attachDisk?: "accepted" | "malformed";
	}>;
	refused: Array<{ why: string; purpose: SignedPurpose; envelope: unknown; now?: number }>;
};
let vectors = published as unknown as Vectors;

let freshPem = () =>
	generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();

/** An envelope signed by `pem` over `text`'s exact bytes, canonical JSON or not. */
function signRaw(pem: string, text: string): SignedEnvelope {
	let payload = Buffer.from(text, "utf8");
	let signature = sign(
		null,
		Buffer.concat([Buffer.from(SIGNED_OBJECT_DOMAIN, "utf8"), payload]),
		createPrivateKey(pem),
	);
	return {
		v: 1,
		keyId: signer(pem).keyId,
		payload: payload.toString("base64url"),
		signature: signature.toString("base64url"),
	};
}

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

test("a helper key proof signs the exact challenge, not a pool signed object", () => {
	let { payload, publicKey, proof } = published.keyProof;
	let key = publicKeyFromRaw(publicKey);
	let envelope = signRaw(
		vectors.otherKey.privateKeyPkcs8Pem,
		Buffer.from(payload, "base64url").toString(),
	);
	expect(verifyPoolKeyProof(payload, proof, key)).toBe(true);
	expect(verifyPoolKeyProof(payload, envelope.signature, key)).toBe(false);
	expect(verifyPoolKeyProof(payload, `${proof}=`, key)).toBe(false);
	expect(verifyPoolKeyProof(payload, proof, publicKeyFromRaw(vectors.signingKey.publicKey))).toBe(
		false,
	);
	expect(
		refusal(
			{ ...envelope, signature: proof },
			trustedKeys([publicKey]),
			"register-key",
			vectors.now,
		),
	)
		.toBe("bad-signature");
});

describe("canonical JSON", () => {
	test("sorts keys at every level, leaves arrays in order, and adds no whitespace", () => {
		expect(canonicalJson({ b: 1, a: { d: [3, 1], c: "x" }, e: null, f: true })).toBe(
			'{"a":{"c":"x","d":[3,1]},"b":1,"e":null,"f":true}',
		);
	});

	test("orders keys by UTF-16 code units, so a key past the Basic Multilingual Plane sorts before U+E000", () => {
		expect(canonicalJson({ "\u{e000}": 1, "\u{1f600}": 2, a: 3 })).toBe(
			'{"a":3,"\u{1f600}":2,"\u{e000}":1}',
		);
	});

	test("escapes only quotes, backslashes and control characters, and refuses a lone surrogate", () => {
		expect(canonicalJson({ s: 'a\u0001\n"\\/é' })).toBe('{"s":"a\\u0001\\n\\"\\\\/é"}');
		expect(() => canonicalJson({ s: "\ud800" })).toThrow(TypeError);
		expect(() => canonicalJson({ ["\udc00"]: 1 })).toThrow(TypeError);
	});

	test("refuses a float, an unsafe integer and undefined, which two implementations could write differently", () => {
		expect(() => canonicalJson({ a: 1.5 })).toThrow(TypeError);
		expect(() => canonicalJson({ a: 2 ** 53 })).toThrow(TypeError);
		expect(() => canonicalJson({ a: undefined } as never)).toThrow(TypeError);
	});
});

/** A value `depth` arrays deep around the number 1. */
function nested(depth: number): CanonicalValue {
	return depth === 0 ? 1 : [nested(depth - 1)];
}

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

	test("each payload and signature byte string has one accepted encoding: any other text for the same bytes is refused as malformed", () => {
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
		let trusted = trustedKeys([signer(pem).publicKey]);
		expect(
			refusal(
				signRaw(pem, '{"expiresAt":2000,"nonce":"n1","purpose":"pair"}'),
				trusted,
				"pair",
				1_000,
			),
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
			expect(refusal(signRaw(pem, text), trusted, "pair", 1_000)).toBe("malformed");
		}
	});

	test("a signed object without a whole-number expiry, or whose payload isn't a JSON object, is refused as malformed", () => {
		let pem = freshPem();
		let trusted = trustedKeys([signer(pem).publicKey]);
		for (
			let text of [
				'{"nonce":"n1","purpose":"pair"}',
				'{"expiresAt":"2000","nonce":"n1","purpose":"pair"}',
				'{"expiresAt":"never","nonce":"n1","purpose":"pair"}',
				'{"expiresAt":null,"nonce":"n1","purpose":"pair"}',
				'{"expiresAt":true,"nonce":"n1","purpose":"pair"}',
				"null",
				"[]",
				'"pair"',
				"2000",
				"not json",
			]
		) {
			expect(refusal(signRaw(pem, text), trusted, "pair", 1_000)).toBe("malformed");
		}
	});

	test("an envelope whose keyId, payload or signature isn't a string is refused as malformed", () => {
		let key = signer(freshPem());
		let trusted = trustedKeys([key.publicKey]);
		let envelope = key.sign("record", 2_000, {});
		for (let field of ["keyId", "payload", "signature"] as const) {
			for (let value of [7, null, ["x"], { x: 1 }]) {
				expect(refusal({ ...envelope, [field]: value }, trusted, "record", 1_000)).toBe(
					"malformed",
				);
			}
		}
	});

	test("an envelope past the size limit in any part is refused as too large, and one at the limit is read", () => {
		let key = signer(freshPem());
		let trusted = trustedKeys([key.publicKey]);
		let envelope = key.sign("record", 2_000, {});
		let large = "A".repeat(MAX_SIGNED_OBJECT_BYTES);
		for (let field of ["payload", "signature"] as const) {
			expect(refusal({ ...envelope, [field]: large }, trusted, "record", 1_000)).toBe("too-large");
		}
		// A key ID is always 16 hex digits, so it can't make an envelope too large.
		expect(refusal({ ...envelope, keyId: large }, trusted, "record", 1_000)).toBe("malformed");
		let room = MAX_SIGNED_OBJECT_BYTES
			- Buffer.byteLength(JSON.stringify({ ...envelope, payload: "" }));
		expect(refusal({ ...envelope, payload: "A".repeat(room) }, trusted, "record", 1_000)).not
			.toBe("too-large");
		expect(refusal({ ...envelope, payload: "A".repeat(room + 1) }, trusted, "record", 1_000))
			.toBe("too-large");
		expect(refusal("x".repeat(MAX_SIGNED_OBJECT_BYTES), trusted, "record", 1_000)).toBe(
			"malformed",
		);
		expect(refusal("x".repeat(MAX_SIGNED_OBJECT_BYTES + 1), trusted, "record", 1_000)).toBe(
			"too-large",
		);
		// The limit counts bytes in UTF-8, not characters: 8,193 two-byte characters are 16,386 bytes.
		expect(refusal("é".repeat(MAX_SIGNED_OBJECT_BYTES / 2 + 1), trusted, "record", 1_000)).toBe(
			"too-large",
		);
		expect(
			refusal(
				{ ...envelope, payload: "é".repeat(Math.ceil(room / 2) + 1) },
				trusted,
				"record",
				1_000,
			),
		).toBe("too-large");
	});

	test("a key ID is computed only for an Ed25519 key", () => {
		expect(() => signingKeyId(generateKeyPairSync("x25519").publicKey)).toThrow(TypeError);
	});

	test("trusts no key whose point has small order or whose encoding isn't canonical", () => {
		// The points of order 1, 2, 4 and 8, each also with its sign bit set, and y = p and y = p + 1.
		let weak = [
			"0000000000000000000000000000000000000000000000000000000000000000",
			"0100000000000000000000000000000000000000000000000000000000000000",
			"ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
			"26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
			"c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
			"edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
			"eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
		];
		for (let hex of weak) {
			for (let signBit of [0, 0x80]) {
				let raw = Buffer.from(hex, "hex");
				raw[31] = raw[31]! | signBit;
				expect(() => trustedKeys([raw.toString("base64url")])).toThrow(TypeError);
			}
		}
		let good = signer(freshPem()).publicKey;
		expect(trustedKeys([good]).size).toBe(1);
		// The same 32 bytes in other text: padded, with an extra character, or in plain base64.
		let unusedBits = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
		for (
			let text of [
				`${good}=`,
				`${good}A`,
				good.slice(0, -1) + unusedBits[unusedBits.indexOf(good.at(-1) ?? "A") ^ 1],
				Buffer.from(good, "base64url").toString("base64"),
			]
		) {
			if (text === good) continue;
			expect(() => trustedKeys([text])).toThrow(TypeError);
		}
	});

	test("refuses as expired at a clock that isn't a finite number", () => {
		let key = signer(freshPem());
		let envelope = key.sign("record", 2_000, {});
		for (let now of [Number.NaN, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY]) {
			expect(refusal(envelope, trustedKeys([key.publicKey]), "record", now)).toBe("expired");
		}
	});

	test("a key ID is 16 lowercase hex digits, as signingKeyId writes it; any other text is malformed", () => {
		let key = signer(freshPem());
		let trusted = trustedKeys([key.publicKey]);
		let envelope = key.sign("record", 2_000, {});
		for (
			let keyId of [
				// Upper-case hex: an ID of digits alone, 1 in about 1,800, reads the same upper-cased.
				`${key.keyId.slice(0, 15)}A`,
				key.keyId.slice(1),
				`${key.keyId}0`,
				"\ud800",
				"",
				`${key.keyId.slice(0, 15)}g`,
			]
		) {
			expect(refusal({ ...envelope, keyId }, trusted, "record", 1_000), keyId).toBe("malformed");
		}
		expect(refusal({ ...envelope, keyId: "0000000000000000" }, trusted, "record", 1_000)).toBe(
			"unknown-key",
		);
	});

	test("a payload nests at most 32 deep, counting the payload object as 1", () => {
		let pem = freshPem();
		let key = signer(pem);
		let trusted = trustedKeys([key.publicKey]);
		// The payload object is depth 1, so a field nesting 31 arrays makes 32.
		let deepest = key.sign("record", 2_000, { n: nested(31) });
		expect(refusal(deepest, trusted, "record", 1_000)).toBeUndefined();
		expect(() => key.sign("record", 2_000, { n: nested(32) })).toThrow(TypeError);
		let tooDeep = `{"expiresAt":2000,"n":${"[".repeat(32)}1${"]".repeat(32)},"purpose":"record"}`;
		let payload = Buffer.from(tooDeep, "utf8");
		let signature = sign(
			null,
			Buffer.concat([Buffer.from(SIGNED_OBJECT_DOMAIN, "utf8"), payload]),
			createPrivateKey(pem),
		);
		expect(
			refusal(
				{
					v: 1,
					keyId: key.keyId,
					payload: payload.toString("base64url"),
					signature: signature.toString("base64url"),
				},
				trusted,
				"record",
				1_000,
			),
		).toBe("malformed");
		// As deep as an envelope's size allows, it's refused the same way, however deep it goes.
		let deepest5000 = `{"expiresAt":2000,"n":${"[".repeat(5_000)}${
			"]".repeat(5_000)
		},"purpose":"record"}`;
		let bytes = Buffer.from(deepest5000, "utf8");
		let signed = sign(
			null,
			Buffer.concat([Buffer.from(SIGNED_OBJECT_DOMAIN, "utf8"), bytes]),
			createPrivateKey(pem),
		);
		expect(
			refusal(
				{
					v: 1,
					keyId: key.keyId,
					payload: bytes.toString("base64url"),
					signature: signed.toString("base64url"),
				},
				trusted,
				"record",
				1_000,
			),
		).toBe("malformed");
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

	test("the records attach-disk takes carry a guest base of 64 lowercase hex characters or none, and those it refuses don't", () => {
		let records = vectors.valid.filter(vector => vector.attachDisk !== undefined);
		expect(records.map(vector => [vector.attachDisk, "guestBase" in vector.fields])).toEqual([
			["accepted", true],
			["accepted", false],
			["malformed", true],
		]);
		for (let { attachDisk, fields } of records) {
			let { guestBase } = fields;
			let wellFormed = guestBase === undefined
				|| (typeof guestBase === "string" && /^[0-9a-f]{64}$/.test(guestBase));
			expect(attachDisk).toBe(wellFormed ? "accepted" : "malformed");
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
