import { describe, expect, it } from "bun:test";
import { ExperimentError } from "@chopin/experiment";

import { StorageError } from "../storage/errors";
import { exchangeRefusal } from "./token-exchange";

describe("a token exchange's refusal", () => {
	it("says as RFC 6749 does why a connector route would refuse the same ask, with that route's word", () => {
		let cases: Array<[string, string, number | undefined]> = [
			["machine-revoked", "invalid_client", 401],
			["machine-reauthorize", "invalid_client", 401],
			["authentication-required", "invalid_client", 401],
			["machine-leased", "invalid_grant", undefined],
			["connector-update-required", "unauthorized_client", undefined],
			["microvm-required", "unauthorized_client", undefined],
			["not-found", "invalid_target", undefined],
			["unavailable", "temporarily_unavailable", 503],
			["credential-invalid", "invalid_grant", undefined],
			["run-unknown", "invalid_grant", undefined],
			["starter-cannot-push", "invalid_grant", undefined],
		];
		for (let [code, error, status] of cases) {
			let refusal = exchangeRefusal(new ExperimentError(code, `Because ${code}`));
			expect(refusal).toEqual({
				error,
				description: `Because ${code}`,
				reason: code,
				...(status ? { status } : {}),
			});
		}
	});

	it("is asked again when storage or anything else fails, and says no more than that", () => {
		for (let error of [new StorageError("conflict", "lost the lease"), new Error("boom")]) {
			expect(exchangeRefusal(error)).toEqual({
				error: "temporarily_unavailable",
				description: "Chopin couldn't answer just now; ask again",
				status: 503,
				reason: "unavailable",
			});
		}
	});
});
