import { expect, test } from "bun:test";
import { clockTime, retryAtAfter, withoutRetryLimit } from "./provider-wait";

test("keeps Atomic's words for a provider's wait without its retry limit or its advice to try again", () => {
	// As Atomic 0.10.28 words a 429 whose Retry-After is over its limit, and one it retried until it gave up.
	expect(
		withoutRetryLimit(
			"Provider rate limit reached (HTTP 429). The 120s wait exceeds the configured 60s retry limit. Switch models or try again after the rate limit resets.",
		),
	).toBe("Provider rate limit reached (HTTP 429).");
	expect(
		withoutRetryLimit("Provider rate limit reached. Switch models or try again in 30s."),
	).toBe("Provider rate limit reached.");
	// Another failure whose server asked for a wait over the limit keeps the provider's own words.
	expect(
		withoutRetryLimit(
			"Server requested 900s retry delay (max: 600s). 503 Service Unavailable: overloaded",
		),
	).toBe("503 Service Unavailable: overloaded");
	// As it words a request it refuses while an earlier server error's wait over the limit lasts.
	expect(
		withoutRetryLimit(
			"503 Service Unavailable: An earlier server error asked to wait 70s more, longer than the configured 60s retry limit. Switch models or try again later.",
		),
	).toBe("503 Service Unavailable: An earlier server error asked to wait 70s more.");
	expect(withoutRetryLimit("Connection reset by peer")).toBe("Connection reset by peer");
	expect(
		withoutRetryLimit(
			"Rate limited.\t\tThe 120s wait exceeds the configured 60s retry limit.\t\tSwitch models or try again later.",
		),
	).toBe("Rate limited.");
	expect(withoutRetryLimit("The 120s wait exceeds the configured 60s retry limit.")).toBe(
		"The 120s wait exceeds the configured 60s retry limit.",
	);
});

test("handles long whitespace inputs without quadratic backtracking", () => {
	let tabs = "\t".repeat(100_000);
	let started = process.cpuUsage();
	expect(withoutRetryLimit(tabs)).toBe(tabs);
	let cpu = process.cpuUsage(started);
	expect((cpu.user + cpu.system) / 1_000).toBeLessThan(200);
});

test("ends a provider's wait counted from now, and only a wait", () => {
	expect(retryAtAfter(120_000, 1_000)).toBe(121_000);
	expect(retryAtAfter(undefined, 1_000)).toBeUndefined();
	expect(retryAtAfter(0, 1_000)).toBeUndefined();
	expect(retryAtAfter("120", 1_000)).toBeUndefined();
});

test("says when a wait ends as a clock does, with its date on another day and its zone when asked", () => {
	let now = Date.UTC(2026, 11, 3, 15, 0);
	let options = { locale: "en-US", timeZone: "UTC" };
	expect(clockTime(Date.UTC(2026, 11, 3, 15, 45), now, options)).toBe("3:45 PM");
	expect(clockTime(Date.UTC(2026, 11, 4, 9, 5), now, options)).toBe("Dec 4, 9:05 AM");
	expect(clockTime(Date.UTC(2026, 11, 3, 15, 45), now, { ...options, zone: true })).toBe(
		"3:45 PM UTC",
	);
	// The reader's own zone decides the day and the hour.
	expect(
		clockTime(Date.UTC(2026, 11, 4, 1, 30), now, { locale: "en-US", timeZone: "America/New_York" }),
	).toBe("8:30 PM");
});
