import { expect, test } from "bun:test";
import { AI_ACCOUNT_UNCHECKED_RUN, NO_AI_ACCOUNT_RUN } from "@chopin/protocol/ai-credentials";
import { failureReason, isConnectorReason, isFixedReason } from "@chopin/protocol/agent-failure";

import { timedOut } from "./acp";
import { githubExpired, githubRefusal } from "./github-token";
import { AI_REFUSED, AI_UNAVAILABLE, BUILD_FAILED, NO_RESULT, STOPPED, WORK_FAILED } from "./run";

test("every sentence a run tells Chopin it ended with is one Chopin keeps as it is", () => {
	let said = [
		STOPPED,
		NO_RESULT,
		BUILD_FAILED,
		WORK_FAILED,
		AI_UNAVAILABLE,
		AI_REFUSED,
		NO_AI_ACCOUNT_RUN,
		AI_ACCOUNT_UNCHECKED_RUN,
		"Chopin restarted, so it ended this run.",
		"Chopin ended this run (build-inactive).",
		"Chopin ended this run (refused).",
		"Chopin ended this run's access to its AI models.",
		...[30_000, 20 * 60_000, 60 * 60_000, 4 * 60 * 60_000].map(timedOut),
		...[
			"repository-forbidden",
			"app-cannot-push",
			"starter-cannot-push",
			"run-unknown",
			"no-grant",
			"another-code",
		].map(code => githubRefusal(code, "octo-org/score.app")),
		githubExpired("octo-org/score.app"),
	];
	for (let sentence of said) {
		expect({ sentence, kept: isConnectorReason(sentence) }).toEqual({ sentence, kept: true });
	}
	let reason = failureReason({ status: 429, provider: "openai", model: "gpt-6-luna" }, "");
	expect(isFixedReason(reason)).toBe(true);
});
