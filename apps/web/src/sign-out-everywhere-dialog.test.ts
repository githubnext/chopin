import { describe, expect, test } from "bun:test";

import { ApiError } from "./api";
import { everywhereFailure, waitLine } from "./sign-out-everywhere-dialog";

describe("signing out everywhere", () => {
	test("says each wait while Chopin restarts, in whole seconds", () => {
		expect(waitLine(1_000)).toBe("Chopin is restarting. Trying again in 1 second…");
		expect(waitLine(250)).toBe("Chopin is restarting. Trying again in 1 second…");
		expect(waitLine(4_200)).toBe("Chopin is restarting. Trying again in 5 seconds…");
	});

	test("says what went wrong and what to do, and counts a try that may have reached Chopin", () => {
		expect(everywhereFailure(new ApiError("logout failed (401)", 401), { login: "ana" })).toEqual({
			message:
				"Your sign-in in this browser has already ended, so Chopin can't tell whose sign-ins to end. Sign in again, then choose Sign out everywhere.",
			reached: false,
		});
		expect(everywhereFailure(new ApiError("logout failed (403)", 403), { login: "ana" }).reached)
			.toBe(false);
		expect(everywhereFailure(new ApiError("logout failed (409)", 409), { login: "ana" })).toEqual({
			message:
				"This browser is signed in to another account now, so Chopin didn't sign anyone out. Reload the page to see which account it is.",
			reached: false,
		});
		// After a try that may have reached Chopin, a 409 says nothing of that one.
		expect(
			everywhereFailure(new ApiError("logout failed (409)", 409), { earlier: true, login: "ana" })
				.message,
		).toBe(
			"This browser is signed in to another account now, so this try signed nobody out. An earlier try may already have signed @ana out everywhere: to be sure, sign in as @ana, then choose Sign out everywhere again.",
		);
		// A try that got no answer, or a server's own failure, may have signed out all the same.
		for (let status of [500, 502, 503, 504]) {
			expect(
				everywhereFailure(new ApiError(`logout failed (${status})`, status), { login: "ana" })
					.reached,
			).toBe(
				true,
			);
		}
		expect(everywhereFailure(new ApiError("logout failed (502)", 502), { login: "ana" }).message)
			.toBe(
				"Chopin stopped before it answered, so you may already be signed out everywhere. Try again to be sure.",
			);
		expect(everywhereFailure(new TypeError("Failed to fetch"), { login: "ana" })).toEqual({
			message:
				"Couldn't reach Chopin, so you may not be signed out everywhere. Check your connection, then try again.",
			reached: true,
		});
	});
});
