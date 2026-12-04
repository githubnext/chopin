import { expect, test } from "bun:test";
import {
	AGENT_TIMED_OUT,
	agentTimedOut,
	failureReason,
	isConnectorReason,
	isFixedReason,
	NO_ROOM_RUN,
	ROOM_REFUSAL,
	roomRefusal,
	tryAgainAt,
	turnFailureKind,
} from "./agent-failure";
import { AI_ACCOUNT_UNCHECKED_RUN, NO_AI_ACCOUNT_RUN } from "./ai-credentials";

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
	// A refused key whose words say the account ran out is its quota.
	expect(turnFailureKind({ status: 401 }, "insufficient_quota")).toBe("quota");
	expect(turnFailureKind({ status: 403 }, "Your credit balance is too low")).toBe("quota");
	// A wait the provider asked for, with no status, is its rate limit, or its quota where it says so.
	expect(turnFailureKind({ retryAt: 1 }, said)).toBe("rate-limited");
	expect(turnFailureKind({ retryAt: 1 }, "You've hit your usage limit")).toBe("quota");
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
	expect<unknown>(failureReason({ status: 429, provider: "openai", model: "gpt-6-luna" }, "")).toBe(
		"Its AI provider's rate limit was reached (HTTP 429, openai/gpt-6-luna).",
	);
	expect<unknown>(
		failureReason({ status: 401, provider: "anthropic", model: "anthropic/claude" }, ""),
	).toBe(
		"Its AI provider refused the sign-in or key it was given (HTTP 401, anthropic/claude).",
	);
	expect<unknown>(failureReason({}, "terminated")).toBe(
		"Its agent's turn failed for another reason.",
	);
	// A name that is not one, as words an agent could put there would be, is left out.
	expect<unknown>(failureReason({ status: 401, provider: "sk-a b", model: "x\ny" }, "")).toBe(
		"Its AI provider refused the sign-in or key it was given (HTTP 401).",
	);
	// Nor is a status that is not one an HTTP answer can have.
	for (let status of [99, 600, 4290, 429.5]) {
		expect<unknown>(failureReason({ status }, "")).toBe(
			"Its agent's turn failed for another reason.",
		);
	}
	expect<unknown>(failureReason({ status: 100 }, "")).toBe(
		"Its agent's turn failed for another reason (HTTP 100).",
	);
	expect<unknown>(failureReason({ status: 599 }, "")).toBe(
		"Its AI provider was unavailable or overloaded (HTTP 599).",
	);
});

test("tells a Planner's failed reply in the same set's words, as Chat says them under the reply", () => {
	expect<unknown>(failureReason({ status: 429, provider: "limited", model: "model" }, "", "reply"))
		.toBe(
			"The AI provider's rate limit was reached (HTTP 429, limited/model).",
		);
	expect<unknown>(failureReason({}, "Incorrect API key provided: sk-abc", "reply")).toBe(
		"The AI provider refused the sign-in or key it was given.",
	);
	expect<unknown>(failureReason({}, "terminated", "reply")).toBe(
		"The model or its provider failed for another reason.",
	);
});

test("knows a reason from the fixed set only exactly as it is written, with or without when to try again", () => {
	let reasons = [
		failureReason({}, ""),
		failureReason({ status: 429 }, ""),
		failureReason({ status: 429, provider: "github-copilot", model: "claude-opus-5.5" }, ""),
		failureReason({ provider: "openai" }, "rate limit"),
		failureReason({ status: 401 }, "", "reply"),
		failureReason({ status: 429, provider: "ollama", model: "llama3:8b" }, ""),
		failureReason({ status: 429, model: "vertex/claude@20241022" }, ""),
	];
	for (let reason of reasons) {
		expect({ reason, known: isFixedReason(reason) }).toEqual({ reason, known: true });
		let timed = reason + tryAgainAt(Date.UTC(2026, 11, 3, 15, 20));
		expect({ timed, known: isFixedReason(timed) }).toEqual({ timed, known: true });
	}
	// Anything near one is not one: it is told by its kind.
	for (
		let near of [
			"Its AI provider's rate limit was reached (HTTP 429)",
			"Its AI provider's rate limit was reached (HTTP 429). ",
			" Its AI provider's rate limit was reached.",
			"its AI provider's rate limit was reached.",
			"Its AI provider's rate limit was reached (HTTP 600).",
			"Its AI provider's rate limit was reached (HTTP 429, sk-proj-abcdefghijklmnop0123).",
			"Its AI provider's rate limit was reached (HTTP 429, user:secret@host).",
			"Its AI provider's rate limit was reached (HTTP 429, https://alice@host).",
			"Its AI provider's rate limit was reached (HTTP 401, a/sk-proj-abcdefghijklmnop0123).",
			"Its AI provider's rate limit was reached (HTTP 401, a.ghp_secretvalue1234567890).",
			"Its AI provider's rate limit was reached (a@github_pat_11ABCDEFG0123456789).",
			"Its AI provider's rate limit was reached (HTTP 429, a b).",
			"Its AI provider's rate limit was reached. Try again at 3:45 PM EST.",
			"Its AI provider's rate limit was reached. Try again at 2026-13-45T99:99:99.000Z.",
			"Its AI provider's rate limit was reached. Try again at 2026-02-31T00:00:00.000Z.",
			"Its AI provider's rate limit was reached. Try again at 2026-12-03T15:20:00Z.",
			"Its AI provider's rate limit was reached. Try again at 2026-12-03T15:20:00.000Z. sk-a",
			"Its AI provider's rate limit was reached.\nAuthorization: Basic dXNlcjpteXNlY3JldA==",
			"Stopped from the connector terminal.",
		]
	) {
		expect({ near, known: isFixedReason(near) }).toEqual({ near, known: false });
	}
});

test("knows a connector's own sentences only exactly as it writes them", () => {
	for (
		let sentence of [
			"Stopped from the connector terminal.",
			"Chopin ended this run (build-inactive).",
			"Chopin restarted, so it ended this run.",
			"Chopin ended this run's access to its AI models.",
			"The local agent finished without submitting an investigation result.",
			"Its agent ran for 4 hours, so chopin stopped it.",
			"Its agent ran for 90 minutes, so chopin stopped it.",
			"Its agent ran for less than a minute, so chopin stopped it.",
			"Local implementation failed. Inspect the connector terminal.",
			"Local work failed. Inspect the connector terminal.",
			NO_AI_ACCOUNT_RUN,
			AI_ACCOUNT_UNCHECKED_RUN,
			"Chopin refused this machine a GitHub token for org/repo (run-unknown), so nothing ran.",
			"The GitHub token for org/repo expired and Chopin couldn't renew it, so this stopped.",
			"Chopin no longer gives this run openai and claude, which its agent started with, so it "
			+ "stopped. Connect the account again, then start it again.",
			"This machine was disconnected from Chopin, so the GitHub token for org/repo can't be "
			+ "renewed and this build stopped.",
		]
	) {
		expect({ sentence, known: isConnectorReason(sentence) }).toEqual({ sentence, known: true });
	}
	for (
		let near of [
			"Stopped from the connector terminal",
			"Stopped from the connector terminal. Its agent said: 401 sk-proj-abcdefghijklmnop0123",
			"Chopin ended this run (Build Inactive).",
			"Chopin ended this run (build-inactive): Bearer gho_secret.",
			"The local agent finished without submitting an investigation result.\n\nThe key is sk-a",
			"Its agent ran for four hours, so chopin stopped it.",
			"Local work failed: ENOENT /home/ana/.ssh/id_rsa",
			"Chopin couldn't give this run its AI models: Bearer gho_secret",
			"Chopin refused this machine a GitHub token for org/repo (run unknown), so nothing ran.",
			"Chopin ended this run (sk-proj-abcdefghijklmnop0123).",
			"Chopin refused this machine a GitHub token for org/ghp_secretvalue1234 (run-unknown), so "
			+ "nothing ran.",
			"The GitHub token for org/repo.sk-proj-abcdef expired and Chopin couldn't renew it, so this "
			+ "stopped.",
			"Chopin no longer gives this run sk-proj-abcdef, which its agent started with, so it "
			+ "stopped. Connect the account again, then start it again.",
			"Chopin gave this machine no GitHub token for org/repo: its owner can't push there, so "
			+ "nothing ran. Ask for write access to org/other, or choose another machine.",
		]
	) {
		expect({ near, known: isConnectorReason(near) }).toEqual({ near, known: false });
	}
});

/** A small deterministic random source, so a failing case is found again. */
function random(seed: number) {
	return () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31;
}

test("every reason failureReason writes is one Chopin keeps as it is, whatever names and status it is given", () => {
	let next = random(7);
	let pick = <T>(items: readonly T[]) => items[Math.floor(next() * items.length)]!;
	let parts = [
		"openai",
		"gpt-6-luna",
		"llama3:8b",
		"claude@2024",
		"a",
		"sk-proj-x",
		"ghp_secret",
		"x",
	];
	let joins = ["/", ":", "@", ".", "-", "", "://", " ", ","];
	let name = () =>
		Array.from({ length: 1 + Math.floor(next() * 3) }, () => pick(parts)).join(pick(joins));
	let statuses = [undefined, 0, 99, 100, 401, 429, 503, 599, 600, 4290, 429.5];
	for (let run = 0; run < 3_000; run++) {
		let facts = {
			...next() < 0.8 ? { status: pick(statuses) } : {},
			...next() < 0.7 ? { provider: name() } : {},
			...next() < 0.7 ? { model: name() } : {},
			...next() < 0.2 ? { retryAt: 1 } : {},
		};
		for (let  of of["run", "reply"] as const) {
			let reason = failureReason(facts, pick(["", "rate limit", "401", "quota"]), of);
			expect({ facts, reason, kept: isFixedReason(reason) }).toEqual({ facts, reason, kept: true });
			// Its names hold no user info, URL or token.
			let named = /\(([^()]*)\)\.$/.exec(reason)?.[1] ?? "";
			expect({ named, credential: /:\/\/|:[^@]*@|(?:^|[\s/.:@])(?:sk-|ghp_)/.test(named) })
				.toEqual({ named, credential: false });
			let timed = reason + tryAgainAt(Date.UTC(2026, 11, 3, 15, 20));
			expect({ timed, kept: isFixedReason(timed) }).toEqual({ timed, kept: true });
		}
	}
});

test("a connector's own words for a launch with no room are a room refusal, as an older connector's were, and Chopin's sentence for it is one it keeps", () => {
	for (let minutes of [1, 10, 99_999]) {
		expect(ROOM_REFUSAL.test(roomRefusal(minutes, "2 agents use 8 GiB of its 8 GiB memory limit")))
			.toBe(
				true,
			);
	}
	expect(
		ROOM_REFUSAL.test(
			"Not run: for 10 minutes this machine had no room for another agent's microVM: 2 agents use 8 GiB.",
		),
	).toBe(true);
	expect(ROOM_REFUSAL.test(NO_ROOM_RUN)).toBe(false);
	expect(isConnectorReason(NO_ROOM_RUN)).toBe(true);
});

test("a run's words for an agent chopin stopped at its time limit are ones Chopin keeps, and the web reads how long it ran from them", () => {
	for (
		let [ms, span] of [
			[20_000, "less than a minute"],
			[60_000, "1 minute"],
			[90 * 60_000, "90 minutes"],
			[60 * 60_000, "1 hour"],
			[4 * 60 * 60_000, "4 hours"],
		] as const
	) {
		let said = agentTimedOut(ms);
		expect(isConnectorReason(said)).toBe(true);
		expect(AGENT_TIMED_OUT.exec(said)?.[1]).toBe(span);
	}
});
