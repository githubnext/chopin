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
const IMDS_SKEW_MS = 2 * 60_000;
const ISSUE_BURST = 2_000;
const ISSUE_PER_SECOND = 20;
const VERIFY_CONCURRENCY = 16;
const NONCES_PER_PURPOSE = 5_000_000_000;
const PAIR_SOURCE_BURST = 1_000;
const MAX_PAIR_SOURCES = 1_024;

export class PoolImageBusy extends Error {
	constructor(readonly status: 429 | 503, readonly retryAfter: number) {
		super("Pool image pairing is busy");
	}
}

export class PoolImageTimingRefused extends Error {
	constructor(readonly differenceMs: number) {
		super("Azure attestation time outside tolerance");
	}
}

export class PoolImageAdmission {
	#tokens = ISSUE_BURST;
	#last?: number;
	#verifying = 0;
	#pairSources = new Map<string, { tokens: number; at: number }>();

	pair(source: string, now: Date) {
		let at = now.getTime();
		let previous = this.#pairSources.get(source);
		if (!previous && this.#pairSources.size >= MAX_PAIR_SOURCES) {
			let oldest = this.#pairSources.entries().next().value;
			if (!oldest || oldest[1].at > at - LIFETIME_MS) throw new PoolImageBusy(429, 5);
			this.#pairSources.delete(oldest[0]);
		}
		let tokens = previous
			? Math.min(
				PAIR_SOURCE_BURST,
				previous.tokens + Math.max(0, at - previous.at) * ISSUE_PER_SECOND / 1000,
			)
			: PAIR_SOURCE_BURST;
		if (tokens < 1) throw new PoolImageBusy(429, 1);
		this.#pairSources.delete(source);
		this.#pairSources.set(source, { tokens: tokens - 1, at: Math.max(at, previous?.at ?? at) });
	}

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
const pairNonce = z.string().regex(/^[0-4][0-9]{9}$/);
const keyNonce = z.string().regex(/^[5-9][0-9]{9}$/);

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
	scope: { purpose: "pair"; resourceId: string } | { purpose: "register-key" },
	envelope: SignedEnvelope,
	now: Date,
) {
	let { purpose } = scope;
	let verified;
	try {
		verified = verifySigned(envelope, trustedKeys([serverKey]), purpose, now.getTime());
	} catch (error) {
		if (error instanceof SignedObjectRefused) {
			return invalid("image challenge signature, purpose or expiry");
		}
		throw error;
	}
	let nonce = (purpose === "pair" ? pairNonce : keyNonce).safeParse(verified.fields.nonce);
	if (!nonce.success || verified.expiresAt > now.getTime() + LIFETIME_MS) {
		return invalid("image challenge fields");
	}
	if (scope.purpose === "pair") {
		if (verified.fields.resourceId !== scope.resourceId) return invalid("pair challenge resource");
		return {
			issued: {
				nonce: nonce.data,
				purpose: scope.purpose,
				payload: envelope.payload,
				issuedAt: new Date(verified.expiresAt - LIFETIME_MS),
				expiresAt: new Date(verified.expiresAt),
			},
			fields: verified.fields,
		};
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
		vm.nonce !== issued.nonce || vm.subscriptionId !== subscriptionId || issued.expiresAt <= now
	) {
		return invalid("IMDS nonce, subscription or challenge expiry");
	}
	let differenceFromIssue = vm.createdAt - issued.issuedAt.getTime();
	let differenceFromNow = vm.createdAt - now.getTime();
	let documentExpiry = vm.expiresAt + IMDS_SKEW_MS;
	if (differenceFromIssue < -IMDS_SKEW_MS) throw new PoolImageTimingRefused(differenceFromIssue);
	if (differenceFromNow > IMDS_SKEW_MS) throw new PoolImageTimingRefused(differenceFromNow);
	if (documentExpiry <= now.getTime()) {
		throw new PoolImageTimingRefused(vm.expiresAt - now.getTime());
	}
	return {
		vmId: vm.vmId,
		challenge: {
			nonce: issued.nonce,
			purpose: issued.purpose,
			payload: issued.payload,
			expiresAt: issued.expiresAt,
			documentExpiresAt: new Date(documentExpiry),
		},
	};
}

export function issuePairChallenge(signer: Signer, resourceId: string, now: Date): SignedEnvelope {
	let expiresAt = Math.floor(now.getTime() / 1000) * 1000 + LIFETIME_MS;
	let nonce = randomInt(NONCES_PER_PURPOSE).toString().padStart(10, "0");
	return signer.sign("pair", expiresAt, { resourceId, nonce });
}

export async function issuePoolKeyChallenge(
	store: MachineStore,
	signer: Signer,
	clock: () => Date,
	fields: { machineId: string; publicKey: string },
): Promise<SignedEnvelope> {
	let purpose = "register-key" as const;
	for (let attempt = 0; attempt < 4; attempt++) {
		let now = clock();
		let issuedAt = new Date(Math.floor(now.getTime() / 1000) * 1000);
		let expiresAt = new Date(issuedAt.getTime() + LIFETIME_MS);
		let nonce = (NONCES_PER_PURPOSE + randomInt(NONCES_PER_PURPOSE)).toString();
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
