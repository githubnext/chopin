import { describe, expect, test } from "bun:test";
import {
	canonicalJson,
	type CanonicalValue,
	type SignedEnvelope,
	SignedObjectRefused,
	signer,
	trustedKeys,
	verifySigned,
} from "./pool-signed";
import published from "./pool-signed.vectors.json";
import checkpoints from "./snapshot-checkpoint.vectors.json";
import { verifyCheckpoint } from "./snapshot-checkpoint";

/** The checkpoint vectors file as docs/pool-signed-objects.md describes it. */
type Vectors = {
	helperKey: { publicKey: string; keyId: string };
	otherKey: { publicKey: string; keyId: string };
	now: number;
	expiresAt: number;
	expected: { document: string; chain: string; generation: number; baseId: string; turn: string };
	vectors: Array<{
		name: string;
		verdict: "accept" | "refuse";
		why?: string;
		resumable?: boolean;
		fields?: Record<string, CanonicalValue>;
		envelope: SignedEnvelope;
	}>;
	anchors: Array<{
		name: string;
		verdict: "accept" | "refuse";
		why?: string;
		resumable?: boolean;
		publicKey: string;
		now: number;
		expiresAt: number;
		expected: { document: string; chain: string; generation: number; baseId: string; turn: string };
		fields: Record<string, CanonicalValue>;
		envelope: SignedEnvelope;
	}>;
};
let vectors = checkpoints as unknown as Vectors;
let helper = signer(published.signingKey.privateKeyPkcs8Pem);
let trusted = trustedKeys([vectors.helperKey.publicKey]);

/** Why the signature layer refuses `envelope`, or undefined when it accepts it. */
function refusal(envelope: unknown): string | undefined {
	try {
		verifySigned(envelope, trusted, "checkpoint", vectors.now);
		return undefined;
	} catch (error) {
		if (error instanceof SignedObjectRefused) return error.reason;
		throw error;
	}
}

describe("the checkpoint attestation vectors", () => {
	test("are signed with the published test keys", () => {
		expect(vectors.helperKey).toEqual({
			publicKey: published.signingKey.publicKey,
			keyId: published.signingKey.keyId,
		});
		expect(vectors.otherKey).toEqual({
			publicKey: published.otherKey.publicKey,
			keyId: published.otherKey.keyId,
		});
	});

	test("give each accepted checkpoint as the test key's exact signature of its fields", () => {
		let accepted = vectors.vectors.filter(vector => vector.verdict === "accept");
		expect(accepted.length).toBeGreaterThan(0);
		for (let vector of accepted) {
			expect(helper.sign("checkpoint", vectors.expiresAt, vector.fields!), vector.name).toEqual(
				vector.envelope,
			);
		}
	});

	test("refuse at the signature only what was changed after signing or signed by another key", () => {
		for (let vector of vectors.vectors) {
			let atSignature = vector.why === "bad-signature" || vector.why === "unknown-key"
				? vector.why
				: undefined;
			expect(refusal(vector.envelope), vector.name).toBe(atSignature);
		}
	});

	test("get Chopin's verdict on every one: accepted ones with their memory image, if any, as signed", () => {
		for (let vector of vectors.vectors) {
			let verified = verifyCheckpoint(
				vector.envelope,
				vectors.helperKey.publicKey,
				vectors.expected,
				vectors.now,
			);
			if (vector.verdict === "refuse") {
				expect(verified, vector.name).toBeUndefined();
				continue;
			}
			expect(verified, vector.name).toBeDefined();
			let fields = vector.fields!;
			if (fields.memory === undefined) {
				expect(verified, vector.name).not.toHaveProperty("memory");
			} else {
				expect(verified!.memory as unknown, vector.name).toEqual({
					memory: fields.memory,
					state: fields.state,
					config: fields.config,
					parent: fields.parent,
					compat: fields.compat,
					terminal: fields.terminal,
				});
			}
		}
	});

	test("hold checkpoints a pool image helper signed, in exactly the bytes Chopin signs the same fields in", () => {
		expect(vectors.anchors.map(anchor => "memory" in anchor.fields)).toEqual([false, true, true]);
		for (let anchor of vectors.anchors) {
			let verified = verifySigned(
				anchor.envelope,
				trustedKeys([anchor.publicKey]),
				"checkpoint",
				anchor.now,
			);
			expect(verified, anchor.name).toEqual({
				purpose: "checkpoint",
				expiresAt: anchor.expiresAt,
				fields: anchor.fields,
			});
			expect(Buffer.from(anchor.envelope.payload, "base64url").toString("utf8"), anchor.name).toBe(
				canonicalJson({ ...anchor.fields, purpose: "checkpoint", expiresAt: anchor.expiresAt }),
			);
		}
	});

	test("get Chopin's verdict on the checkpoints a pool image helper signed, accepted ones with the memory image as it signed it", () => {
		expect(vectors.anchors.map(anchor => anchor.verdict)).toEqual(["accept", "refuse", "accept"]);
		for (let anchor of vectors.anchors) {
			let verified = verifyCheckpoint(
				anchor.envelope,
				anchor.publicKey,
				anchor.expected,
				anchor.now,
			);
			if (anchor.verdict === "refuse") {
				expect(verified, anchor.name).toBeUndefined();
				continue;
			}
			expect(verified, anchor.name).toBeDefined();
			let { memory, state, config, parent, compat, terminal } = anchor.fields;
			if (memory === undefined) expect(verified, anchor.name).not.toHaveProperty("memory");
			else {
				expect(verified!.memory as unknown, anchor.name).toEqual({
					memory,
					state,
					config,
					parent,
					compat,
					terminal,
				});
			}
		}
	});

	test("accept a turn's end, the disk alone, as checkpoints have always been", () => {
		let [disk] = vectors.vectors;
		expect(disk!.fields).not.toHaveProperty("memory");
		expect(
			verifyCheckpoint(disk!.envelope, vectors.helperKey.publicKey, vectors.expected, vectors.now),
		)
			.toMatchObject(disk!.fields!);
	});
});
