/**
 * A History viewer's request for the summaries its sessions lack: one `version-summary` job per set
 * of sessions, written on the AI accounts of whoever asked first (`EnqueueJob.payerId`). Where each
 * person's work runs on their own accounts, a viewer with none is told so, unless summaries someone
 * else asked for are already on their way, which every viewer then waits for.
 */
import { versionSummaryKey } from "./version-summary";
import { TargetMovedOn } from "../storage/errors";

import type { Payer } from "../ai/payer";
import type { JobService } from "./service";
import type { VersionSummaryInput } from "./version-summary";

/** How many requests' jobs are remembered, newest last. */
const MAX_REMEMBERED = 1_000;
/**
 * How long after a request's job failed it is asked for again, doubling with each failure in a row
 * up to `MAX_RETRY_AFTER_MS`: a fault fixed since, such as a deploy, is summarized at a later open,
 * and one that isn't costs an attempt at most this often.
 */
const RETRY_AFTER_MS = 10 * 60_000;
const MAX_RETRY_AFTER_MS = 24 * 60 * 60_000;
/**
 * How many times one History open reads its sessions, as it arrives and again each time a newer
 * request's job was queued meanwhile, before it gives up for this open.
 */
const ARRIVALS = 3;

type Sessions = VersionSummaryInput["versions"];

/**
 * A History request as it arrives: History's job target's generation (`arrived`), then the sessions
 * without a summary, read after it.
 */
export type HistoryRequest = { arrived: number; versions: Sessions };

export type HistorySummariesDeps = {
	jobs: Pick<JobService, "enqueueScheduler" | "generation" | "get">;
	/** Whether the document's work runs on the AI accounts of whoever caused it. */
	perPerson: (channelId: string) => boolean;
	/**
	 * Why `userId` has nothing their summaries could be written on, or undefined where they have:
	 * `no-ai-account`, which tells them to add an AI account, or `unavailable` where that wouldn't
	 * help (under the Copilot SDK, a sign-in without Copilot).
	 */
	unpaid: (userId: string) => Promise<"no-ai-account" | "unavailable" | undefined>;
	wake: () => void;
	now?: () => Date;
};

export class HistorySummaries {
	#deps: HistorySummariesDeps;
	/** Each request's job, by its key (`versionSummaryKey`). */
	#asked = new Map<string, string>();

	constructor(deps: HistorySummariesDeps) {
		this.#deps = deps;
	}

	/**
	 * A request as it arrives: History's job target's generation, then the sessions it asks about,
	 * read after it. Its first job is enqueued only while the target is still at that generation.
	 */
	async arrive(channelId: string, read: () => Promise<Sessions>): Promise<HistoryRequest> {
		let arrived = await this.#deps.jobs.generation(channelId, "version-summary", "history");
		return { arrived, versions: await read() };
	}

	/**
	 * Queues `request`'s summaries, or answers why not. Where a newer request queued its job after this
	 * one arrived, the sessions are read again (`read`), as by a request arriving now, up to `ARRIVALS`
	 * times: the newest sessions' summary is then queued or waited for, never dropped for an older one.
	 */
	async ask(
		channelId: string,
		request: HistoryRequest,
		by: Payer,
		read: () => Promise<Sessions>,
	): Promise<"pending" | "unavailable" | "no-ai-account" | "complete"> {
		let key = versionSummaryKey(request.versions);
		if (this.#deps.perPerson(channelId)) {
			let asked = this.#asked.get(key);
			let running = asked && await this.#deps.jobs.get(channelId, asked);
			if (running && ["pending", "running"].includes(running.job.state)) return "pending";
			let unpaid = await this.#deps.unpaid(by.userId);
			if (unpaid) return unpaid;
		}
		let now = (this.#deps.now ?? (() => new Date()))().getTime();
		for (let arrival = 1;; arrival++) {
			let answer = await this.#queue(channelId, request, by, now);
			if (answer !== "moved" || arrival >= ARRIVALS) {
				return answer === "moved" ? "unavailable" : answer;
			}
			request = await this.arrive(channelId, read);
			if (request.versions.length === 0) return "complete";
		}
	}

	/**
	 * The request's first job, then one more for each that failed once its wait passed: each under a key
	 * of its own, so a request has at most one job on its way, however many ask at once. Each is
	 * enqueued only while History's target is still where it was, in the same write: the first job at
	 * the generation the request arrived at, a retry at that of the job it follows. So a request never
	 * supersedes the job of a newer one: `moved` where a newer one queued since.
	 */
	async #queue(
		channelId: string,
		request: HistoryRequest,
		by: Payer,
		now: number,
	): Promise<"pending" | "unavailable" | "moved"> {
		let key = versionSummaryKey(request.versions);
		let follows = request.arrived;
		for (let retry = 0;; retry++) {
			let enqueued;
			try {
				enqueued = await this.#deps.jobs.enqueueScheduler({
					channelId,
					type: "version-summary",
					targetKey: "history",
					idempotencyKey: retry ? `${key}:retry-${retry}` : key,
					input: { generatorVersion: 1, versions: request.versions },
					payerId: by.userId,
					whileGeneration: follows,
				});
			} catch (error) {
				if (error instanceof TargetMovedOn) return "moved";
				throw error;
			}
			let { job, repeated } = enqueued;
			if (!repeated) {
				this.#asked.set(key, job.id);
				for (let oldest of this.#asked.keys()) {
					if (this.#asked.size <= MAX_REMEMBERED) break;
					this.#asked.delete(oldest);
				}
			}
			let wait = Math.min(RETRY_AFTER_MS * 2 ** retry, MAX_RETRY_AFTER_MS);
			if (job.state === "failed" && job.updatedAt.getTime() + wait <= now) {
				follows = job.targetGeneration;
				continue;
			}
			this.#deps.wake();
			// A job that completed, or failed too lately to ask again yet, leaves its missing rows plain.
			return job.state === "pending" || job.state === "running" ? "pending" : "unavailable";
		}
	}
}
