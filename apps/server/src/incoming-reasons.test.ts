import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { failureReason, tryAgainAt } from "@chopin/protocol/agent-failure";

import { BUILD_REASONS, DISCONNECTED } from "./tasks/build-reasons";
import { implementationSchemas } from "./tasks/connector";
import { classifyIncoming } from "./incoming-reasons";
import { PROVIDER_SECRETS, providerWordsWithSecrets } from "./chat/provider-secrets.test-fixtures";

let warned: unknown[][] = [];
let warn: ReturnType<typeof spyOn> | undefined;
beforeEach(() => {
	warned = [];
	warn = spyOn(console, "warn").mockImplementation((...args: unknown[]) => void warned.push(args));
});
afterEach(() => warn?.mockRestore());

test("a reason Chopin writes is kept as it is, and nothing is logged", () => {
	let fixed = failureReason({ status: 429, provider: "openai", model: "gpt-6-luna" }, "");
	for (
		let kept of [
			fixed,
			fixed + tryAgainAt(Date.UTC(2026, 11, 3, 15, 20)),
			failureReason({}, "", "reply"),
			"Stopped from the connector terminal.",
			"Its agent ran for 4 hours, so chopin stopped it.",
		]
	) {
		expect<unknown>(classifyIncoming(kept, { from: "test" })).toBe(kept);
	}
	expect<unknown>(classifyIncoming(DISCONNECTED, { from: "test", known: BUILD_REASONS }))
		.toBe(DISCONNECTED);
	expect(warned).toEqual([]);
});

test("anything else is told only by its kind, and its words go to the log, masked", () => {
	for (let [shape, words] of Object.entries(providerWordsWithSecrets())) {
		let said = classifyIncoming(words, { from: "test" });
		expect({ shape, said }).toEqual({
			shape,
			said: "Its AI provider refused the sign-in or key it was given." as never,
		});
		expect(classifyIncoming(words, { from: "test", of: "reply" })).toStartWith(
			"The AI provider refused",
		);
	}
	// A server sentence is a build's own, not a connector's: from a connector it is told by its kind.
	expect<unknown>(classifyIncoming(DISCONNECTED, { from: "test" }))
		.toBe("Its agent's turn failed for another reason.");
	let logged = JSON.stringify(warned);
	expect(logged).toContain("[test]");
	expect(logged).toContain("401");
	expect(logged).not.toContain(PROVIDER_SECRETS[0]!);
});

test("a sentence near one Chopin writes is told by its kind", () => {
	for (
		let near of [
			"Its AI provider's rate limit was reached (HTTP 429)",
			"Its AI provider's rate limit was reached. Try again at 3:45 PM EST.",
			"Stopped from the connector terminal. Its agent said: 401 Bearer gho_secretvalue123456789",
			"Your local agent disconnected. sk-proj-abcdefghijklmnop0123",
		]
	) {
		expect<unknown>(classifyIncoming(near, { from: "test", known: BUILD_REASONS })).not.toBe(near);
	}
});

test("a connector's report is classified as it arrives, before anything keeps it", () => {
	let schema = implementationSchemas(false).report_implementation_build!;
	let id = crypto.randomUUID();
	for (let [shape, words] of Object.entries(providerWordsWithSecrets())) {
		let report = schema.parse({ id, state: "failed", error: words.slice(0, 2000) });
		expect({ shape, error: report.error }).toEqual({
			shape,
			error: "Its AI provider refused the sign-in or key it was given.",
		});
	}
	expect(schema.parse({ id, state: "failed", error: "Stopped from the connector terminal." }).error)
		.toBe("Stopped from the connector terminal.");
});
