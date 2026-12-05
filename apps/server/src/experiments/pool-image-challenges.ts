import { randomInt } from "node:crypto";
import type { PoolImageChallenge, PoolImageChallengeUse } from "../storage/model";
import type { MachineStore } from "../storage/port";
import { z } from "zod";
import { AttestationRefused } from "./pool-attestation";
import { imdsResponse, verifyImdsDocument } from "./pool-imds";
import {
	publicKeyFromRaw,
	type SignedEnvelope,
	SignedObjectRefused,
	type Signer,
	trustedKeys,
	verifySigned,
} from "./pool-signed";

const LIFETIME_MS = 5 * 60_000;
const ISSUE_BURST = 2_000;
const ISSUE_PER_SECOND = 20;
const VERIFY_CONCURRENCY = 16;

export class PoolImageBusy extends Error {
	constructor(readonly status: 429 | 503, readonly retryAfter: number) {
		super("Pool image pairing is busy");
	}
}

export class PoolImageAdmission {
	#tokens = ISSUE_BURST;
	#last?: number;
	#verifying = 0;

	issue(now: Date) {
		let at = now.getTime();
		if (this.#last === undefined || at > this.#last) {
			this.#tokens = Math.min(
				ISSUE_BURST,
				this.#tokens + (at - (this.#last ?? at)) * ISSUE_PER_SECOND / 1000,
			);
			this.#last = at;
		}
		if (this.#tokens < 1) throw new PoolImageBusy(429, 1);
		this.#tokens--;
	}

	async verify<T>(work: () => Promise<T>): Promise<T> {
		if (this.#verifying >= VERIFY_CONCURRENCY) throw new PoolImageBusy(503, 1);
		this.#verifying++;
		try {
			return await work();
		} finally {
			this.#verifying--;
		}
	}
}
const nonceValue = z.string().regex(/^[0-9]{10}$/);

const envelope = z.strictObject({
	v: z.literal(1),
	keyId: z.string(),
	payload: z.string(),
	signature: z.string(),
});
export const poolImageAnswer = z.object({ challenge: envelope, document: imdsResponse });
export const registerPoolImageKey = poolImageAnswer.extend({ proof: z.string().length(86) })
	.strict();
export const poolImagePublicKey = z.string().length(43).refine(text => {
	try {
		publicKeyFromRaw(text);
		return true;
	} catch {
		return false;
	}
});

function invalid(check: string): never {
	throw new AttestationRefused("attestation-invalid", check);
}

export async function readPoolImageChallenge(
	store: MachineStore,
	serverKey: string,
	purpose: PoolImageChallenge["purpose"],
	envelope: SignedEnvelope,
	now: Date,
) {
	let verified;
	try {
		verified = verifySigned(envelope, trustedKeys([serverKey]), purpose, now.getTime());
	} catch (error) {
		if (error instanceof SignedObjectRefused) {
			return invalid("image challenge signature, purpose or expiry");
		}
		throw error;
	}
	let nonce = nonceValue.safeParse(verified.fields.nonce);
	if (!nonce.success || verified.expiresAt > now.getTime() + LIFETIME_MS) {
		return invalid("image challenge fields");
	}
	let issued = await store.poolImageChallenge(nonce.data, now);
	if (
		!issued || issued.purpose !== purpose || issued.payload !== envelope.payload
		|| issued.expiresAt.getTime() !== verified.expiresAt
		|| verified.expiresAt > issued.issuedAt.getTime() + LIFETIME_MS
	) {
		return invalid("image challenge not issued or already used");
	}
	return { issued, fields: verified.fields };
}

export async function attestPoolImageChallenge(
	issued: PoolImageChallenge,
	document: z.infer<typeof imdsResponse>,
	subscriptionId: string,
	clock: () => Date,
	admission: PoolImageAdmission,
	openssl: string,
): Promise<{ vmId: string; challenge: PoolImageChallengeUse }> {
	let vm = await admission.verify(() => verifyImdsDocument(document, openssl));
	let now = clock();
	if (
		vm.nonce !== issued.nonce || vm.subscriptionId !== subscriptionId
		|| vm.createdAt < issued.issuedAt.getTime() || vm.createdAt > now.getTime()
		|| vm.expiresAt <= now.getTime() || issued.expiresAt <= now
	) return invalid("IMDS nonce, subscription or time");
	return {
		vmId: vm.vmId,
		challenge: {
			nonce: issued.nonce,
			purpose: issued.purpose,
			payload: issued.payload,
			documentExpiresAt: new Date(vm.expiresAt),
		},
	};
}

export async function issuePoolImageChallenge(
	store: MachineStore,
	signer: Signer,
	clock: () => Date,
	scope: { purpose: "pair" } | { purpose: "register-key"; machineId: string; publicKey: string },
): Promise<SignedEnvelope> {
	let { purpose, ...fields } = scope;
	for (let attempt = 0; attempt < 4; attempt++) {
		let now = clock();
		let issuedAt = new Date(Math.floor(now.getTime() / 1000) * 1000);
		let expiresAt = new Date(issuedAt.getTime() + LIFETIME_MS);
		let nonce = randomInt(10_000_000_000).toString().padStart(10, "0");
		let envelope = signer.sign(purpose, expiresAt.getTime(), { ...fields, nonce });
		let issued: PoolImageChallenge = {
			nonce,
			purpose,
			payload: envelope.payload,
			issuedAt,
			expiresAt,
		};
		let reserved = await store.reservePoolImageChallenge(issued, now);
		if (reserved === "reserved") return envelope;
		if (reserved === "full") throw new PoolImageBusy(429, 5);
	}
	throw new Error("Could not reserve a pool image challenge");
}
