import { expect, test } from "bun:test";

import { chopinWords } from "@chopin/protocol/agent-failure";
import { ToolBoundaryError as AtomicToolBoundaryError } from "../harness/atomic/adapter";
import { ProviderFailure } from "../harness/turn-errors";
import { PlannerDisconnectedError, ToolBoundaryError } from "../harness/remote/link";
import { PlannerReplyError, ReplyFailedError } from "./reply-policy";
import { failureText, loggedFailure, turnFailureOf } from "./turn-failure";
import { PROVIDER_SECRETS, providerWordsWithSecrets } from "./provider-secrets.test-fixtures";

const BASE = { suspended: false, request: "req-1", focus: "child-1" };

test("a model or harness failure is told by its kind in Chopin's words, never its own, with the turn it ended", () => {
	expect<unknown>(turnFailureOf({ ...BASE, error: new Error("429 Too Many Requests") })).toEqual({
		kind: "error",
		detail: "The AI provider's rate limit was reached.",
		request: "req-1",
		focus: "child-1",
	});
});

test("a provider's wait longer than a turn makes says when it ends, with the status and the Planner's own model", () => {
	let error = new ProviderFailure(
		"Provider rate limit reached (HTTP 429). The 120s wait exceeds the configured 60s retry limit. Switch models or try again after the rate limit resets.",
		{ status: 429, provider: "limited", model: "model", retryAt: 1_796_311_366_853 },
	);
	let failure = turnFailureOf({ ...BASE, error });
	expect<unknown>(failure).toEqual({
		kind: "error",
		detail: "The AI provider's rate limit was reached (HTTP 429, limited/model).",
		retryAt: 1_796_311_366_853,
		request: "req-1",
		focus: "child-1",
	});
	expect(failureText(failure, error)).toBe(failure.detail!);
	// Only Chopin's own adapter says when a wait ends: a time on any other error is not one.
	expect(
		turnFailureOf({
			...BASE,
			error: Object.assign(new Error("429"), { retryAt: 1_796_311_366_853 }),
		}),
	).not.toHaveProperty("retryAt");
});

test("no credential a provider's words echo reaches what the room is told, in any shape it takes", () => {
	for (let [shape, words] of Object.entries(providerWordsWithSecrets())) {
		for (
			let error of [
				new Error(words),
				new ProviderFailure(words, { status: 401, provider: "limited", model: "model" }),
			]
		) {
			let failure = turnFailureOf({ ...BASE, error });
			let told = JSON.stringify(failure) + failureText(failure, error);
			for (let secret of PROVIDER_SECRETS) {
				expect({ shape, leaked: told.includes(secret) }).toEqual({ shape, leaked: false });
			}
			expect(failure.detail).toStartWith("The AI provider refused the sign-in or key it was given");
		}
	}
});

test("a failed turn's own line is Chopin's words where nothing else says why, and the server's log keeps the provider's, masked", () => {
	let timeout = new Error(
		"Request timed out: Authorization: Bearer gho_secretvalue1234567890abcdef",
	);
	let timedOut = turnFailureOf({ ...BASE, error: timeout });
	expect(timedOut).toEqual({ kind: "timed-out", request: "req-1", focus: "child-1" });
	expect<unknown>(failureText(timedOut, timeout)).toBe("The reply took too long.");
	let unchecked = new ReplyFailedError();
	expect<unknown>(failureText(turnFailureOf({ ...BASE, error: unchecked }), unchecked)).toBe(
		unchecked.message,
	);
	let interruption = chopinWords("Chopin's tool approval was denied.");
	let refused = turnFailureOf({ ...BASE, error: new Error("aborted"), interruption });
	expect<unknown>(failureText(refused, new Error("aborted"), interruption)).toBe(interruption);
	let logged = loggedFailure(timeout);
	expect(logged).toContain("Request timed out");
	expect(logged).not.toContain("gho_secretvalue");
});

test("a failure that is not an error says the agent could not be reached, with no words of its own", () => {
	expect(turnFailureOf({ ...BASE, error: "gone" })).toEqual({
		kind: "unreachable",
		request: "req-1",
		focus: "child-1",
	});
});

test("a turn that took too long is timed out, however the timeout is worded", () => {
	for (
		let message of [
			"Request timed out",
			"ETIMEDOUT",
			"The operation timed out after 30s",
			"deadline exceeded",
		]
	) {
		expect(turnFailureOf({ ...BASE, error: new Error(message) }).kind).toBe("timed-out");
	}
	let named = new Error("aborted");
	named.name = "TimeoutError";
	expect(turnFailureOf({ ...BASE, error: named }).kind).toBe("timed-out");
});

test("a tool the turn was refused, and a tool it needed that is not offered, end it with no server jargon attached", () => {
	let refused = turnFailureOf({
		...BASE,
		error: new Error("aborted"),
		interruption: "Chopin's tool approval was denied.",
	});
	expect(refused).toEqual({ kind: "refused", request: "req-1", focus: "child-1" });
	let tool = turnFailureOf({
		...BASE,
		error: new Error("aborted"),
		interruption: "Chopin's tool boundary failure: bash",
	});
	expect(tool).toEqual({ kind: "tool", request: "req-1", focus: "child-1" });
});

test("a machine whose connection dropped under the reply is dropped, not a failure of the reply", () => {
	expect(turnFailureOf({ ...BASE, suspended: true, error: new Error("link closed") })).toEqual({
		kind: "dropped",
		request: "req-1",
		focus: "child-1",
	});
});

test("a reply the check could not verify says nothing in the server's words", () => {
	expect(turnFailureOf({ ...BASE, error: new PlannerReplyError("chopin could not verify") }))
		.toEqual({ kind: "error", request: "req-1", focus: "child-1" });
});

test("a turn nobody typed has no request or focus to retry", () => {
	expect<unknown>(turnFailureOf({ suspended: false, error: new Error("boom") })).toEqual({
		kind: "error",
		detail: "The model or its provider failed for another reason.",
	});
});

test("an interruption that is not a refusal, such as a restart, is an error with no detail of the server's", () => {
	expect(
		turnFailureOf({ ...BASE, error: new Error("aborted"), interruption: "Chopin is restarting." }),
	).toEqual({ kind: "error", request: "req-1", focus: "child-1" });
});

test("a tool the harness's boundary stopped the turn on is a tool failure, whichever harness said so, with none of the boundary's words", () => {
	for (
		let error of [
			new ToolBoundaryError("Chopin's tool boundary failure: bash"),
			new ToolBoundaryError("An isolated Planner turn cannot offer bash."),
			new ToolBoundaryError("The machine redefined Chopin's read_plan."),
			new AtomicToolBoundaryError("Atomic offered unexpected tools: bash."),
		]
	) {
		expect(turnFailureOf({ ...BASE, error })).toEqual({
			kind: "tool",
			request: "req-1",
			focus: "child-1",
		});
	}
});

test("a boundary stop on a turn whose connection dropped is still dropped", () => {
	expect(
		turnFailureOf({
			...BASE,
			suspended: true,
			error: new ToolBoundaryError("Chopin's tool boundary failure: bash"),
		}).kind,
	).toBe("dropped");
});

test("an unplanned disconnect error classifies as dropped even when suspended is false", () => {
	expect(
		turnFailureOf({
			...BASE,
			suspended: false,
			error: new PlannerDisconnectedError(),
		}),
	).toEqual({
		kind: "dropped",
		request: "req-1",
		focus: "child-1",
	});
	expect(
		turnFailureOf({
			...BASE,
			suspended: false,
			interruption: "Chopin is restarting.",
			error: new PlannerDisconnectedError(),
		}).kind,
	).toBe("dropped");
});
