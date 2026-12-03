/**
 * A History viewer's request for the summaries its sessions lack: one `version-summary` job per set
 * of sessions, written on the AI accounts of whoever asked first (`EnqueueJob.payerId`). Where each
 * person's work runs on their own accounts, a viewer with none is told so, unless summaries someone
 * else asked for are already on their way, which every viewer then waits for.
 */
import { versionSummaryKey } from "./version-summary";

import type { Payer } from "../ai/payer";
import type { JobService } from "./service";
import type { VersionSummaryInput } from "./version-summary";

/** How many requests' jobs are remembered, newest last. */
const MAX_REMEMBERED = 1_000;

export type HistorySummariesDeps = {
	jobs: Pick<JobService, "enqueueScheduler" | "get">;
	/** Whether the document's work runs on the AI accounts of whoever caused it. */
	perPerson: (channelId: string) => boolean;
	/**
	 * Why `userId` has nothing their summaries could be written on, or undefined where they have:
	 * `no-ai-account`, which tells them to add an AI account, or `unavailable` where that wouldn't
	 * help (under the Copilot SDK, a sign-in without Copilot).
	 */
	unpaid: (userId: string) => Promise<"no-ai-account" | "unavailable" | undefined>;
	wake: () => void;
};

export class HistorySummaries {
	#deps: HistorySummariesDeps;
	/** Each request's job, by its key (`versionSummaryKey`). */
	#asked = new Map<string, string>();

	constructor(deps: HistorySummariesDeps) {
		this.#deps = deps;
	}

	async ask(
		channelId: string,
		versions: VersionSummaryInput["versions"],
		by: Payer,
	): Promise<"pending" | "unavailable" | "no-ai-account"> {
		let key = versionSummaryKey(versions);
		if (this.#deps.perPerson(channelId)) {
			let asked = this.#asked.get(key);
			let running = asked && await this.#deps.jobs.get(channelId, asked);
			if (running && ["pending", "running"].includes(running.job.state)) return "pending";
			let unpaid = await this.#deps.unpaid(by.userId);
			if (unpaid) return unpaid;
		}
		let { job, repeated } = await this.#deps.jobs.enqueueScheduler({
			channelId,
			type: "version-summary",
			targetKey: "history",
			idempotencyKey: key,
			input: { generatorVersion: 1, versions },
			payerId: by.userId,
		});
		if (!repeated) {
			this.#asked.set(key, job.id);
			for (let oldest of this.#asked.keys()) {
				if (this.#asked.size <= MAX_REMEMBERED) break;
				this.#asked.delete(oldest);
			}
		}
		this.#deps.wake();
		// A finished job with the same key will not run again, so its missing rows stay plain.
		return job.state === "pending" || job.state === "running" ? "pending" : "unavailable";
	}
}
