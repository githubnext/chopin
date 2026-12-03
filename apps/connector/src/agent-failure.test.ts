import { expect, test } from "bun:test";
import { failureReason, turnFailureKind } from "./agent-failure";

test("tells a failed turn's kind by its HTTP status before anything it said", () => {
	let said = "anything at all";
	expect(turnFailureKind({ status: 429 }, said)).toBe("rate-limited");
	expect(turnFailureKind({ status: 429 }, "You exceeded your current quota")).toBe("quota");
	expect(turnFailureKind({ status: 402 }, said)).toBe("quota");
	expect(turnFailureKind({ status: 401 }, said)).toBe("auth");
	expect(turnFailureKind({ status: 403 }, said)).toBe("auth");
	expect(turnFailureKind({ status: 413 }, said)).toBe("too-large");
	expect(turnFailureKind({ status: 503 }, "Rate limit reached")).toBe("unavailable");
	expect(turnFailureKind({ status: 529 }, said)).toBe("unavailable");
	expect(turnFailureKind({ status: 408 }, said)).toBe("unavailable");
	// A wait the provider asked for, with no status, is its rate limit.
	expect(turnFailureKind({ retryAt: 1 }, said)).toBe("rate-limited");
	// The agent's own end settles it.
	expect(turnFailureKind({ kind: "refused", status: 429 }, said)).toBe("refused");
});

test("reads a failed turn's words only where its status tells nothing, and knows nothing else as other", () => {
	expect(turnFailureKind({}, "Provider rate limit reached (HTTP 429).")).toBe("rate-limited");
	expect(turnFailureKind({}, "You've hit your usage limit")).toBe("quota");
	expect(turnFailureKind({}, "Incorrect API key provided")).toBe("auth");
	expect(turnFailureKind({}, "prompt is too long: context length exceeded")).toBe("too-large");
	expect(turnFailureKind({ status: 400 }, "maximum context length is 128000 tokens")).toBe(
		"too-large",
	);
	expect(turnFailureKind({}, "529 overloaded_error: Overloaded")).toBe("unavailable");
	expect(turnFailureKind({}, "Connection error.: fetch failed")).toBe("unavailable");
	expect(turnFailureKind({ status: 400 }, "Provider finish_reason: content_filter")).toBe("other");
	expect(turnFailureKind({}, "terminated")).toBe("other");
});

test("tells Chopin a failure in its own words, with only a status and names of the agent's", () => {
	expect(failureReason({ status: 429, provider: "openai", model: "gpt-6-luna" }, "")).toBe(
		"Its AI provider's rate limit was reached (HTTP 429, openai/gpt-6-luna).",
	);
	expect(failureReason({ status: 401, provider: "anthropic", model: "anthropic/claude" }, "")).toBe(
		"Its AI provider refused the sign-in or key it was given (HTTP 401, anthropic/claude).",
	);
	expect(failureReason({}, "terminated")).toBe("Its agent's turn failed for another reason.");
	// A name that is not one, as words an agent could put there would be, is left out.
	expect(failureReason({ status: 401, provider: "sk-a b", model: "x\ny" }, "")).toBe(
		"Its AI provider refused the sign-in or key it was given (HTTP 401).",
	);
	// Nor is a status that is not one an HTTP answer can have.
	expect(failureReason({ status: 4290 }, "")).toBe("Its agent's turn failed for another reason.");
});
