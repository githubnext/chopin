import { describe, expect, it, spyOn } from "bun:test";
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

	it("says the default words for its kind when the refusal has none of its own", () => {
		let cases: Array<[string, string]> = [
			["unavailable", "Chopin couldn't answer just now; ask again"],
			["machine-revoked", "The actor token isn't a live machine's token"],
			["connector-update-required", "This machine's connector can't be given launch tokens"],
			["not-found", "This Chopin doesn't issue tokens for that resource"],
			["credential-invalid", "That credential gets no token here"],
		];
		for (let [code, description] of cases) {
			expect(exchangeRefusal(new ExperimentError(code, code)).description, code).toBe(description);
		}
	});

	it("logs a failure that isn't storage's by its kind alone, never its words, and a storage failure not at all", () => {
		let logged = spyOn(console, "error").mockImplementation(() => {});
		try {
			exchangeRefusal(new TypeError("token chopin_p_secret was not a string"));
			exchangeRefusal("a thrown string");
			exchangeRefusal(new StorageError("conflict", "lost the lease"));
			expect(logged.mock.calls).toEqual([
				["chopin: a token exchange failed - TypeError"],
				["chopin: a token exchange failed - string"],
			]);
		} finally {
			logged.mockRestore();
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
