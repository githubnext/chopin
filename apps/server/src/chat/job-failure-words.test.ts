/**
 * A background Planner job whose model's provider fails it in words that echo credentials: what its
 * job, the room and its Decision card are told is a reason from Chopin's fixed set, never the words,
 * whether the failure was thrown, streamed, or its provider's own (`ProviderFailure`).
 */
import { expect, test } from "bun:test";

import { writeup } from "../conversation-plan/prose-job";
import { CARD, record } from "../conversation-plan/prose-job.test-fixtures";
import { ProviderFailure } from "../harness/turn-errors";
import { harness, installJobCleanup, JOB, until } from "./job.test-fixtures";
import { PROVIDER_SECRETS, providerWordsWithSecrets } from "./provider-secrets.test-fixtures";
import * as Chat from "./service";

import type { ConversationPlan } from "@chopin/protocol";
import type { ClassifiedReason } from "@chopin/protocol/agent-failure";

installJobCleanup();

/** A failed prose job for the decision `record()` saves, with `reason`, as a card reads it. */
function failedProse(reason: ClassifiedReason) {
	let job: ConversationPlan.Job = {
		id: `prose:${CARD}:decided:${CARD}:1`,
		kind: "prose",
		target: CARD,
		trigger: `decided:${CARD}:1`,
		status: "failed",
		attempts: 1,
		reason,
		at: "2026-10-07T00:00:00.000Z",
	};
	return writeup({ conversationPlanJobs: [job], conversationPlanPendingEffects: [] }, record());
}

/** How each run of the job fails: thrown as it starts, or streamed as it runs. */
const FAILING = {
	thrown: (h: ReturnType<typeof harness>, error: Error) => h.setSendError(error),
	streamed: (h: ReturnType<typeof harness>, error: Error) => {
		void until(() => h.prompts.length === 1).then(() => {
			h.emitPart({ type: "error", error });
			h.emit("session.idle");
		});
	},
};

test("a job its provider failed in words that echo credentials tells its job, the room and its card only the kind", async () => {
	for (let [shape, words] of Object.entries(providerWordsWithSecrets())) {
		for (
			let error of [
				new Error(words),
				new ProviderFailure(words, { status: 401, provider: "limited", model: "model" }),
			]
		) {
			for (let [how, fail] of Object.entries(FAILING)) {
				let h = harness();
				fail(h, error);
				let outcome = await Chat.job(h.context, JOB, "prompt", "session");
				let name = `${shape}, ${error.name}, ${how}`;
				expect({ name, status: outcome.status }).toEqual({ name, status: "failed" });
				if (outcome.status === "done") continue;
				expect({ name, reason: outcome.reason.startsWith("The AI provider refused") })
					.toEqual({ name, reason: true });
				let card = failedProse(outcome.reason);
				let told = JSON.stringify([outcome, h.frames, h.chat.entries, card]);
				for (let secret of PROVIDER_SECRETS) {
					expect({ name, leaked: told.includes(secret) }).toEqual({ name, leaked: false });
				}
			}
		}
	}
});

test("a job its provider asked to wait on says so in Chopin's words, never Atomic's retry limit", async () => {
	for (let [how, fail] of Object.entries(FAILING)) {
		let h = harness();
		fail(
			h,
			new ProviderFailure(
				"Provider rate limit reached (HTTP 429). The 120s wait exceeds the configured 60s retry limit. Switch models or try again after the rate limit resets.",
				{ status: 429, provider: "limited", model: "model", retryAt: Date.now() + 120_000 },
			),
		);
		let outcome = await Chat.job(h.context, JOB, "prompt", "session");
		let said = "The AI provider's rate limit was reached (HTTP 429, limited/model).";
		expect<unknown>({ how, outcome }).toEqual({ how, outcome: { status: "failed", reason: said } });
		if (outcome.status === "done") continue;
		expect<unknown>({ how, card: failedProse(outcome.reason)?.reason }).toEqual({
			how,
			card: said,
		});
	}
});
