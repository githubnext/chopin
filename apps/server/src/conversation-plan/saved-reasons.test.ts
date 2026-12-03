import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { serialize } from "@chopin/dialect/serialize";
import { ulid } from "@chopin/dialect/ulid";
import { chopinWords } from "@chopin/protocol/agent-failure";

import { aiAccountUncheckedFor, NO_PAYER, noAiAccountFor, signedOutFor } from "../ai/payer";
import { RESTART_INTERRUPTED } from "../chat/service";
import { PROVIDER_SECRETS, providerWordsWithSecrets } from "../chat/provider-secrets.test-fixtures";
import { restoredInvestigation } from "../experiments/reasons";
import { spikeCallout } from "../experiments/spikes";
import { DISCONNECTED, WITHDRAWN } from "../tasks/build-reasons";
import { restoreBuilds } from "../tasks/builds";
import { openPlan } from "../testing/plan";
import * as Plan from "../plan/service";
import { JOB_REASONS, savedJobs } from "./job-reasons";
import * as Jobs from "./jobs";
import { AT, card } from "./jobs.test-fixtures";

import type { Investigation } from "@chopin/experiment/records";

let warn: ReturnType<typeof spyOn> | undefined;
beforeEach(() => {
	warn = spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => warn?.mockRestore());

/** A saved failed job whose reason is `reason`, as a sidecar holds it. */
function failed(reason: string) {
	let running = Jobs.start(Jobs.enqueue([], card("m1"), AT), "refine:W1:m1", AT);
	let settled = Jobs.settle(running, "refine:W1:m1", {
		status: "failed",
		reason: chopinWords(reason),
	}, AT);
	return JSON.parse(JSON.stringify(settled));
}

test("a saved job's reason that holds a provider's words is told by its kind as the document opens", () => {
	for (let [shape, words] of Object.entries(providerWordsWithSecrets())) {
		let [job] = savedJobs(failed(words.slice(0, 500)));
		expect({ shape, reason: job!.reason }).toEqual({
			shape,
			reason: "The AI provider refused the sign-in or key it was given." as never,
		});
		for (let secret of PROVIDER_SECRETS) {
			expect({ shape, leaked: JSON.stringify(job).includes(secret) })
				.toEqual({ shape, leaked: false });
		}
	}
	expect(savedJobs(failed("429 Too Many Requests"))[0]?.reason)
		.toBe(chopinWords("The AI provider's rate limit was reached."));
});

test("a document whose saved job holds a provider's words opens with only their kind", async () => {
	let { plan, backend, server, channel } = await openPlan();
	plan.conversationPlanJobs = failed(providerWordsWithSecrets().all.slice(0, 500));
	await Plan.persist(plan);
	await Plan.close(plan);
	let reopened = await Plan.open(channel.id, backend, server);
	try {
		expect<unknown>(reopened.conversationPlanJobs[0]?.reason)
			.toBe("The AI provider refused the sign-in or key it was given.");
	} finally {
		await Plan.close(reopened);
	}
});

test("a saved job's reason Chopin wrote is kept as it is", () => {
	for (
		let reason of [
			"interrupted",
			"The Planner queue is full.",
			"The Planner's write_decision_prose failed twice: the document changed while it was being written.",
			"The Planner ended without calling refine_decision.",
			"credential-rotated",
			NO_PAYER,
			noAiAccountFor("ana"),
			aiAccountUncheckedFor("mona-lisa"),
			signedOutFor("cy"),
			RESTART_INTERRUPTED,
			"The AI provider's rate limit was reached (HTTP 429, limited/model).",
		]
	) {
		expect({ reason, kept: savedJobs(failed(reason))[0]?.reason }).toEqual({
			reason,
			kept: reason as never,
		});
	}
	// Near one, it is not one.
	for (
		let near of [
			"Planner tool boundary failure: edit_plan",
			"The Planner ended without calling refine_decision. sk-proj-abcdefghijklmnop0123",
			"interrupted: Bearer gho_secretvalue1234567890",
		]
	) {
		expect({ near, kept: savedJobs(failed(near))[0]?.reason === near }).toEqual({
			near,
			kept: false,
		});
	}
	expect(JOB_REASONS.length).toBeGreaterThan(0);
});

/** A saved first build that failed with `error`. */
function savedBuild(error: string) {
	return [{
		id: "0f5b2c1e-8d3a-4b6f-9a21-7c4e5d6f7a8b",
		user: "U_ana",
		connectionId: "laptop",
		repositoryId: "R_test",
		checkout: { repository: "org/repo", commit: "0".repeat(40) },
		planRevision: 1,
		graphVersion: 1,
		graphRevision: 1,
		createdAt: "2026-12-03T15:00:00.000Z",
		expiresAt: 0,
		state: "failed",
		error,
	}];
}

test("a saved build's error that holds a provider's words is told by its kind when it is read", () => {
	for (let [shape, words] of Object.entries(providerWordsWithSecrets())) {
		let [build] = restoreBuilds(savedBuild(words.slice(0, 2000)));
		expect({ shape, error: build!.error }).toEqual({
			shape,
			error: "Its AI provider refused the sign-in or key it was given." as never,
		});
	}
	for (let error of [DISCONNECTED, WITHDRAWN, "Stopped in Chopin by @ana."]) {
		expect({ error, kept: restoreBuilds(savedBuild(error))[0]!.error }).toEqual({
			error,
			kept: error as never,
		});
	}
});

/** A saved prototype that failed with `progress`. */
function failedSpike(progress: string): Investigation {
	return {
		id: crypto.randomUUID(),
		documentId: crypto.randomUUID(),
		requester: "U_1",
		brief: "brief",
		revision: 1,
		state: "failed",
		generation: 1,
		expiresAt: 0,
		createdAt: 0,
		updatedAt: 0,
		progress,
		views: {},
		decisions: [],
		receipts: {},
		spike: {
			digest: "sha256:x",
			passage: "We are unsure whether drag handles work on touch.",
			callout: ulid(),
			login: "maggie",
			placed: true,
		},
	};
}

test("a saved investigation or prototype that failed in a provider's words is told by its kind, its callout too", () => {
	for (let [shape, words] of Object.entries(providerWordsWithSecrets())) {
		let restored = restoredInvestigation(failedSpike(words.slice(0, 2000)));
		expect({ shape, progress: restored.progress }).toEqual({
			shape,
			progress: "Its AI provider refused the sign-in or key it was given.",
		});
		let callout = serialize({ type: "root", children: [spikeCallout(restored)] });
		for (let secret of PROVIDER_SECRETS) {
			expect({ shape, leaked: callout.includes(secret) }).toEqual({ shape, leaked: false });
		}
	}
	let unstarted = failedSpike("The local agent disconnected before it could start.");
	expect(restoredInvestigation(unstarted)).toBe(unstarted);
	let running = { ...failedSpike("Running server tests"), state: "running" as const };
	expect(restoredInvestigation(running)).toBe(running);
});
