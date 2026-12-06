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

import type { RestoreCompatibility } from "../storage/model";
import { restoreCompatibility } from "./memory-resume";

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
});

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const size = z.number().int().positive();

/**
 * A memory checkpoint's attestation: the disk checkpoint's fields and, all together, the memory image the
 * helper wrote with it. A checkpoint carries either none of these or all of them.
 */
const memoryFields = fields.extend({
	memory: z.strictObject({ digest: sha256, bytes: size }),
	state: z.strictObject({ digest: sha256, bytes: size }),
	config: z.strictObject({ digest: sha256 }),
	parent: z.number().int().positive().nullable(),
	compat: restoreCompatibility,
	terminal: z.boolean(),
});

/** The memory image a checkpoint's attestation names, as the helper signed it. */
export type CheckpointMemory = Omit<z.infer<typeof memoryFields>, keyof z.infer<typeof fields>>;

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
	/** The memory image the helper attested with this checkpoint; none for a disk-only checkpoint. */
	memory?: CheckpointMemory;
};
type Expect = Pick<Checkpoint, "document" | "chain" | "generation" | "baseId"> & { turn?: string };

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
		let disk = fields.safeParse(verified.fields);
		let withMemory = disk.success ? undefined : memoryFields.safeParse(verified.fields);
		if (!disk.success && !withMemory?.success) return undefined;
		let { document, chain, generation, baseId, turn, digest } = disk.success
			? disk.data
			: withMemory!.data!;
		if (
			document !== expected.document || chain !== expected.chain
			|| generation !== expected.generation
			|| baseId !== expected.baseId
			|| (expected.turn !== undefined && turn !== expected.turn)
		) return undefined;
		let [signerKeyId] = keys.keys();
		let memory = withMemory?.success
			? (({ memory, state, config, parent, compat, terminal }) => ({
				memory,
				state,
				config,
				parent,
				compat,
				terminal,
			}))(withMemory.data)
			: undefined;
		return {
			document,
			chain,
			generation,
			baseId,
			digest,
			turn,
			signerKeyId: signerKeyId!,
			attestationFingerprint: checkpointFingerprint(attestation)!,
			...(memory ? { memory } : {}),
		};
	} catch (error) {
		if (error instanceof SignedObjectRefused) return undefined;
		throw error;
	}
}

/**
 * What a wake that resumes memory hands the helper with its record: the memory image as Chopin
 * recorded it from the helper's signed checkpoint, the document and terminal flag copied as signed,
 * never derived from the lease. The helper refuses to restore unless `document` is the record's own
 * and `terminal` is true, then checks each file against its digest and size.
 */
export type AttestedMemory = {
	document: string;
	terminal: boolean;
	parent: number | null;
	memory: { digest: string; bytes: number };
	state: { digest: string; bytes: number };
	config: { digest: string };
	compat: RestoreCompatibility;
};

export function signWakeRecord(
	signing: Signer,
	{ document, generation, digest }: Pick<Checkpoint, "document" | "generation" | "digest">,
	helperKeyId: string,
	now: number,
	attested?: AttestedMemory,
): SignedEnvelope {
	return signing.sign("record", now + WAKE_RECORD_MS, {
		document,
		generation,
		digest,
		helperKeyId,
		...(attested ? { attested } : {}),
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
