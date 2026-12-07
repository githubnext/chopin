import { expect, test } from "bun:test";
import { AI_PROVIDERS } from "@chopin/protocol/ai-credentials";
import { isConnectorReason } from "@chopin/protocol/agent-failure";

import * as toldChopin from "./told-chopin";
import type { Told } from "./told-chopin";

/**
 * The words each of `told-chopin.ts`'s sentences can take: every code and case it writes apart, and
 * repositories whose names are as GitHub allows. A new sentence there fails this test until it has
 * its words here, and then until Chopin keeps each (`isConnectorReason`).
 */
const WORDS: Record<string, unknown[][]> = {
	endedBy: [["build-inactive"], ["server-restarted"], ["refused"], ["run-unknown"]],
	outOfReach: [[10 * 60_000], [60_000], [90_000], [20_000]],
	timedOut: [[20_000], [60_000], [20 * 60_000], [60 * 60_000], [4 * 60 * 60_000], [90 * 60_000]],
	forgottenMessage: [[]],
	withdrawn: [
		...AI_PROVIDERS.map(provider => [[provider]]),
		[["openai", "anthropic"]],
		[["github-copilot", "openai", "claude"]],
	],
	githubRefusal: [
		"repository-forbidden",
		"app-cannot-push",
		"starter-cannot-push",
		"run-unknown",
		"no-grant",
		"github-token-forbidden",
		"another-code",
	].map(code => [code, "octo-org/score.app"]),
	githubExpired: [["octo-org/.github"], ["a_b/c-d"]],
	githubWithdrawn: [
		"repository-forbidden",
		"starter-cannot-push",
		"app-cannot-push",
		"revoked",
		"another-code",
	].map(code => ["octo-org/score", code]),
};

test("every sentence a run can tell Chopin it ended with is one Chopin keeps as it is", () => {
	let said: string[] = [];
	for (let [name, sentence] of Object.entries(toldChopin)) {
		if (typeof sentence === "string") {
			said.push(sentence);
			continue;
		}
		let words = WORDS[name];
		expect({ name, words: words !== undefined }).toEqual({ name, words: true });
		for (let each of words!) said.push((sentence as (...args: unknown[]) => string)(...each));
	}
	expect(said.length).toBeGreaterThan(30);
	for (let sentence of said) {
		expect({ sentence, kept: isConnectorReason(sentence) }).toEqual({ sentence, kept: true });
	}
});

test("words written anywhere else are no sentence a run can tell Chopin", () => {
	// @ts-expect-error Only told-chopin.ts writes a `Told`, so `bun run types` refuses this.
	let told: Told = "Chopin stopped this run for a reason nobody listed.";
	expect(isConnectorReason(told)).toBe(false);
});
