/**
 * A plan marked ready goes back to a draft when someone edits it. Its Planner is then asked, once
 * for that revision and only after the edits stop, to check the plan and mark it ready again, so a
 * typo fixed by a member doesn't leave Build waiting until someone notices.
 */

import { PLANNER_NAME } from "@chopin/protocol/planner-name";

import { changedSinceReady } from "./plan-state";

import type { Instruction } from "../chat/server-instruction";
import type { DocumentTarget, Plan } from "../plan/service";
import type { PlanState } from "./plan-state";

/** What the Planner is told when an edit made its ready plan a draft again. */
export function staleReadyInstruction(markRevision: number, currentRevision: number): string {
	return [
		`This document changed after its plan was marked ready at revision ${markRevision}, so the `
		+ `plan is a Draft again at revision ${currentRevision}. Read the plan as it is now.`,
		`- If the change leaves what the code must do as it was (wording, a typo, a comment), mark `
		+ `it ready at revision ${currentRevision} with a one-line reason.`,
		"- If it changes what the code must do, leave it a Draft, say in a sentence or two what "
		+ "must change, and revise the plan.",
		"Don't start a build.",
	].join("\n");
}

/** The turn's notice id: one per document revision, so a repeat or a restart starts none again. */
export function staleReadyNotice(channelId: string, revision: number): string {
	return `plan-state-wake:${channelId}:${revision}`;
}

/**
 * The Planner turn for `plan` now, or none once its plan isn't a ready plan changed since. It runs
 * on the AI accounts of `by`, whose edit changed the plan, where that is known.
 */
export function staleReadyTurn(
	channelId: string,
	plan: Plan,
	by?: string,
): Instruction | undefined {
	let state = plan.planState;
	if (!changedSinceReady(state, plan.revision)) return undefined;
	let revision = plan.revision;
	return {
		handle: PLANNER_NAME,
		text: staleReadyInstruction(state.revision, revision),
		said: "Checking the plan after it changed",
		about: {
			notice: staleReadyNotice(channelId, revision),
			spent: () => !changedSinceReady(plan.planState, plan.revision),
			...(by ? { payerId: by } : {}),
		},
	};
}

export type StaleReadyWakeOptions = {
	/** The plan's state and revision now, or nothing for a document that can't be woken. */
	read: (channelId: string) => Promise<{ state?: PlanState; revision: number } | undefined>;
	/** Whether the document's Planner is in a turn now: a wake waits for it to end. */
	busy: (channelId: string) => boolean;
	/** Starts the turn under the document's existing Planner owner; whether Chat accepted it. */
	start: (channelId: string, compose: (plan: Plan) => Instruction | undefined) => Promise<boolean>;
	/** The document's `checking` changed. */
	changed?: (channelId: string) => void;
	/** How long edits must stop before the Planner is asked. */
	debounceMs?: number;
	/** The least time between two wakes of one document. */
	spacingMs?: number;
	after?: (delayMs: number, action: () => void) => () => void;
	now?: () => number;
	error?: (err: unknown) => void;
};

/**
 * Wakes a document's Planner when a person's edit makes its ready plan a draft again: once the
 * edits stop for `debounceMs`, never while its Planner is working, at most once per revision, and
 * at least `spacingMs` apart. Edits Chopin's own agents write wake nobody, so a Planner editing a
 * plan it marked ready is never woken by its own edit. What it waits on is in memory: a restart,
 * or a Planner that wasn't there to ask, is made up for by `check` when the document's Planner
 * becomes available, and the turn's notice id keeps a revision from being asked about twice.
 */
export class StaleReadyWake {
	#options: StaleReadyWakeOptions;
	#pending = new Map<string, () => void>();
	/** The revision each document's Planner was last asked to check, and when. */
	#woken = new Map<string, { revision: number; at: number }>();
	/** Who made each document's latest edit: the check runs on their AI accounts. */
	#by = new Map<string, string>();
	#closed = false;

	constructor(options: StaleReadyWakeOptions) {
		this.#options = options;
	}

	/** A committed edit: a person's schedules a check once edits stop. */
	schedule(target: DocumentTarget): void {
		if (this.#closed || target.author === undefined) return;
		this.#by.set(target.channelId, target.cause ?? target.author);
		this.#later(target.channelId, this.#options.debounceMs ?? 30_000);
	}

	/** The document's Planner became available: ask it if its plan still waits to be checked. */
	check(channelId: string): void {
		if (this.#closed) return;
		this.#later(channelId, this.#options.debounceMs ?? 30_000);
	}

	/** Whether the Planner was asked to check `revision` of the document. */
	checking(channelId: string, revision: number): boolean {
		return this.#woken.get(channelId)?.revision === revision;
	}

	forget(channelId: string): void {
		this.#pending.get(channelId)?.();
		this.#pending.delete(channelId);
		this.#woken.delete(channelId);
		this.#by.delete(channelId);
	}

	close(): void {
		this.#closed = true;
		for (let cancel of this.#pending.values()) cancel();
		this.#pending.clear();
	}

	#later(channelId: string, delayMs: number): void {
		this.#pending.get(channelId)?.();
		let after = this.#options.after ?? ((delay, action) => {
			let timer = setTimeout(action, delay);
			return () => clearTimeout(timer);
		});
		let cancel = after(delayMs, () => {
			if (this.#pending.get(channelId) !== cancel) return;
			this.#pending.delete(channelId);
			void this.#wake(channelId).catch(err => this.#options.error?.(err));
		});
		this.#pending.set(channelId, cancel);
	}

	async #wake(channelId: string): Promise<void> {
		if (this.#closed) return;
		let read = await this.#options.read(channelId);
		if (!read || !changedSinceReady(read.state, read.revision)) return;
		let last = this.#woken.get(channelId);
		if (last && last.revision >= read.revision) return;
		if (this.#options.busy(channelId)) {
			this.#later(channelId, this.#options.debounceMs ?? 30_000);
			return;
		}
		let now = this.#options.now?.() ?? Date.now();
		let wait = last ? last.at + (this.#options.spacingMs ?? 300_000) - now : 0;
		if (wait > 0) {
			this.#later(channelId, wait);
			return;
		}
		this.#woken.set(channelId, { revision: read.revision, at: now });
		this.#options.changed?.(channelId);
		let by = this.#by.get(channelId);
		let started = await this.#options.start(
			channelId,
			plan => staleReadyTurn(channelId, plan, by),
		);
		if (!started && this.#woken.get(channelId)?.revision === read.revision) {
			// Nobody was asked: the plan doesn't say it is being checked, and `check` asks again
			// once its Planner is available.
			if (last) this.#woken.set(channelId, last);
			else this.#woken.delete(channelId);
			this.#options.changed?.(channelId);
		}
	}
}
