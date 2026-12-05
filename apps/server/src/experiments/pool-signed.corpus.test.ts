import { expect, test } from "bun:test";
import { SignedObjectRefused, type SignedPurpose, trustedKeys, verifySigned } from "./pool-signed";
import corpus from "./pool-signed.corpus.json";

type Verdict = string | { expiresAt: number; fields: Record<string, unknown> };

/** What `verifySigned` answers: the reason it refuses, or what it accepts. */
function verdict(
	envelope: string,
	purpose: SignedPurpose,
	trusted: ReturnType<typeof trustedKeys>,
): Verdict {
	try {
		let { expiresAt, fields } = verifySigned(envelope, trusted, purpose, corpus.now);
		return { expiresAt, fields };
	} catch (error) {
		if (error instanceof SignedObjectRefused) return error.reason;
		throw error;
	}
}

test("every envelope of the shared corpus gets the verdict it names, for each purpose", () => {
	let trusted = trustedKeys(corpus.trustedKeys);
	for (let item of corpus.cases) {
		for (let purpose of ["record", "pair"] as const) {
			expect([item.label, purpose, verdict(item.envelope, purpose, trusted)]).toEqual([
				item.label,
				purpose,
				item[purpose] as Verdict,
			]);
		}
	}
});
