import { createHash } from "node:crypto";
import { z } from "zod";
import {
	MAX_SIGNED_OBJECT_BYTES,
	type SignedEnvelope,
	SignedObjectRefused,
	type Signer,
	trustedKeys,
	verifySigned,
} from "./pool-signed";

const CHECKPOINT_AGE_MS = 400 * 24 * 60 * 60_000;
/** How far ahead of Chopin's clock a helper's may run when it signs a checkpoint. */
const HELPER_CLOCK_SKEW_MS = 5 * 60_000;
const WAKE_RECORD_MS = 5 * 60_000;

const fields = z.strictObject({
	document: z.string().min(1).max(128),
	chain: z.string().regex(/^planner-(?:0|[1-9][0-9]{0,15})$/),
	generation: z.number().int().positive(),
	baseId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
	digest: z.string().regex(/^[0-9a-f]{64}$/),
	turn: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
	/**
	 * A fork copier's: the attestation fingerprint of the saved point it copied, which a helper signs
	 * only for an image it checked has that saved point's digest.
	 */
	copyOf: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});

const envelope = z.strictObject({
	v: z.literal(1),
	keyId: z.string(),
	payload: z.string(),
	signature: z.string(),
});

export function checkpointFingerprint(value: unknown): string | undefined {
	if (typeof value === "string") {
		if (Buffer.byteLength(value, "utf8") > MAX_SIGNED_OBJECT_BYTES) return undefined;
		try {
			value = JSON.parse(value) as unknown;
		} catch {
			return undefined;
		}
	}
	let parsed = envelope.safeParse(value);
	if (!parsed.success) return undefined;
	let text = JSON.stringify(parsed.data);
	if (Buffer.byteLength(text, "utf8") > MAX_SIGNED_OBJECT_BYTES) return undefined;
	return createHash("sha256").update(text).digest("hex");
}

export type Checkpoint = z.infer<typeof fields> & {
	signerKeyId: string;
	attestationFingerprint: string;
};
type Expect = Pick<Checkpoint, "document" | "chain" | "generation" | "baseId"> & {
	turn?: string;
	/** The saved point a copier's checkpoint must say it copied; none for any other's, which names none. */
	copyOf?: string;
};

export function verifyCheckpoint(
	attestation: unknown,
	publicKey: string,
	expected: Expect,
	now: number,
): Checkpoint | undefined {
	try {
		let keys = trustedKeys([publicKey]);
		let verified = verifySigned(attestation, keys, "checkpoint", now);
		if (verified.expiresAt - now > CHECKPOINT_AGE_MS + HELPER_CLOCK_SKEW_MS) return undefined;
		let parsed = fields.safeParse(verified.fields);
		if (!parsed.success) return undefined;
		let { document, chain, generation, baseId, turn } = parsed.data;
		if (
			document !== expected.document || chain !== expected.chain
			|| generation !== expected.generation
			|| baseId !== expected.baseId
			|| (expected.turn !== undefined && turn !== expected.turn)
			// A copy's checkpoint only from the copier of exactly that saved point, and from nobody else.
			|| parsed.data.copyOf !== expected.copyOf
		) return undefined;
		let [signerKeyId] = keys.keys();
		return {
			...parsed.data,
			signerKeyId: signerKeyId!,
			attestationFingerprint: checkpointFingerprint(attestation)!,
		};
	} catch (error) {
		if (error instanceof SignedObjectRefused) return undefined;
		throw error;
	}
}

export function signWakeRecord(
	signing: Signer,
	{ document, generation, digest }: Pick<Checkpoint, "document" | "generation" | "digest">,
	helperKeyId: string,
	now: number,
): SignedEnvelope {
	return signing.sign("record", now + WAKE_RECORD_MS, {
		document,
		generation,
		digest,
		helperKeyId,
	});
}

export function signBaseRecord(
	signing: Signer,
	{ baseId, digest }: Pick<Checkpoint, "baseId" | "digest">,
	helperKeyId: string,
	now: number,
): SignedEnvelope {
	return signing.sign("record", now + WAKE_RECORD_MS, { baseId, digest, helperKeyId });
}
