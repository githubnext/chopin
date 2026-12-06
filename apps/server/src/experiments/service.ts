import { createHash } from "node:crypto";
import {
	canonical,
	ExperimentError,
	initialState,
	parseResult,
	requestSchema,
} from "@chopin/experiment";
import type { ClassifiedReason } from "@chopin/protocol/agent-failure";
import type { Investigation, InvestigationState, Spike } from "@chopin/experiment/records";
import type { RunInput } from "@chopin/experiment";
import { applySelection, selectionPatchSchema } from "@chopin/experiment/selection";
import type {
	ExperimentStore,
	InvestigationClaim,
	StoredInvestigation,
} from "../storage/experiments";
import type { Lease } from "../storage/model";
import { z } from "zod";
import { POOL_CHOICE } from "@chopin/protocol/connector";
import * as Plan from "../plan/service";
import { investigationDocument } from "./document";

export const CLAIM_MS = 60_000;
export function fingerprint(value: unknown) {
	return createHash("sha256").update(canonical(value)).digest("hex");
}
export function fail(code: string, message = code): never {
	throw new ExperimentError(code, message);
}

/** The states in which an investigation's run is under way, and may hold credentials. */
const RUNNING = new Set<InvestigationState>(["queued", "running", "publishing"]);

export class Experiments {
	/**
	 * `ended` hears of each investigation whose run this process ended, as the write that ended it
	 * returns: from queued, running or publishing to any other state, with the attempt that ended
	 * (its `generation`).
	 */
	constructor(
		readonly store: ExperimentStore,
		private lease: () => Lease,
		private changed: (documentId: string) => void = () => {},
		private now = () => Date.now(),
		private ended: (id: string, attempt: number) => void = () => {},
	) {}
	#saved(before: Investigation, after: Investigation) {
		if (RUNNING.has(before.state) && !RUNNING.has(after.state)) {
			this.ended(after.id, after.generation);
		}
		this.changed(after.documentId);
		if (after.childId) this.changed(after.childId);
	}
	async create(
		documentId: string,
		requester: string,
		brief: string,
		id: string = crypto.randomUUID(),
		spike?: Spike,
		buildBlocker?: string,
	) {
		let existing = await this.store.get(id);
		if (existing) {
			if (
				existing.documentId !== documentId || existing.requester !== requester
				|| existing.brief !== brief
				|| existing.buildBlocker !== buildBlocker
			) fail("idempotency-conflict");
			return existing;
		}
		if (!brief.trim() || brief.length > 8000) fail("invalid-brief");
		if ((await this.store.list(documentId)).length >= 100) fail("experiment-limit");
		let at = this.now();
		let value: Investigation = {
			id,
			documentId,
			requester,
			brief,
			...(buildBlocker ? { buildBlocker } : {}),
			...(spike ? { spike } : {}),
			revision: 0,
			state: "requested",
			generation: 0,
			expiresAt: 0,
			createdAt: at,
			updatedAt: at,
			progress: "",
			views: {},
			decisions: [],
			receipts: {},
		};
		if (!await this.store.save(value, undefined, this.lease())) fail("revision-conflict");
		this.changed(documentId);
		return value;
	}
	setBuildBlocker(documentId: string, id: string, revision: number, reason: string | null) {
		if (reason !== null && (!reason.trim() || reason.length > 1000)) fail("invalid-reason");
		return this.mutate(id, value => {
			if (value.documentId !== documentId || value.spike) fail("not-found");
			if (value.buildBlocker === (reason ?? undefined)) return;
			if (value.revision !== revision) fail("revision-conflict");
			if (reason === null) delete value.buildBlocker;
			else value.buildBlocker = reason;
		});
	}
	async mutate(
		id: string,
		action: (value: StoredInvestigation) => void,
		assigned?: InvestigationClaim,
		/** When it changed, when that was before now: as of when it was asked for. */
		at?: Date,
		/** Its person's sign-out generation, kept with an attempt it queues (`ExperimentStore.save`). */
		attemptGeneration?: number,
	) {
		for (let attempt = 0; attempt < 5; attempt++) {
			let current = await this.store.get(id);
			if (!current) fail("not-found");
			let value = structuredClone(current);
			action(value);
			if (canonical(value) === canonical(current)) return current;
			value.revision++;
			value.updatedAt = at ? Math.min(at.getTime(), this.now()) : this.now();
			if (
				await this.store.save(value, current.revision, this.lease(), assigned, attemptGeneration)
			) {
				this.#saved(current, value);
				return value;
			}
		}
		fail("revision-conflict");
	}
	/**
	 * Queues an attempt. One asked for `at`, before its person's sign-in was read, counts as begun
	 * then, so signing them out everywhere at or after it refuses it (`signedOutSince`); with
	 * `generation`, their sign-out generation read before their sign-in was last checked for it, it
	 * is refused once that has grown, whatever any clock says.
	 */
	authorize(id: string, connectionId: string, input: RunInput, at?: Date, generation?: number) {
		let parsed = requestSchema.parse(input);
		return this.mutate(
			id,
			value => {
				if (
					value.input && value.connectionId === connectionId
					&& canonical(value.input) === canonical(parsed)
				) return;
				if (
					value.state !== "requested" || parsed.id !== value.id
					|| parsed.documentId !== value.documentId
					|| parsed.brief !== value.brief || parsed.requester !== value.requester
				) fail("invalid-state");
				value.input = parsed;
				value.connectionId = connectionId;
				value.state = "queued";
			},
			undefined,
			at,
			generation,
		);
	}
	/**
	 * Claims a queued attempt. With `revision`, only the record as read then: one that changed since,
	 * as a Run asked for again would change it, isn't claimed on what was decided about that read.
	 */
	claim(id: string, connectionId: string, assigned?: InvestigationClaim, revision?: number) {
		return this.mutate(id, value => {
			if (value.connectionId !== connectionId) fail("connection-forbidden");
			if (value.state === "running" && value.expiresAt > this.now()) return;
			if (value.state !== "queued") fail("invalid-state");
			if (revision !== undefined && value.revision !== revision) fail("revision-conflict");
			value.generation++;
			value.expiresAt = this.now() + CLAIM_MS;
			value.state = "running";
			if (assigned) value.claim = assigned;
			if (value.spike) value.spike.startedAt = this.now();
		}, assigned);
	}
	reconnect(
		id: string,
		connectionId: string,
		generation: number,
		assigned: InvestigationClaim,
		mayReconnect: (value: StoredInvestigation) => boolean,
	) {
		return this.mutate(id, value => {
			if (
				value.generation !== generation || value.claim?.machineId !== assigned.machineId
				|| value.claim.tokenHash !== assigned.tokenHash || !mayReconnect(value)
			) fail("connection-forbidden");
			if (value.connectionId === connectionId) return;
			value.connectionId = connectionId;
			value.expiresAt = this.now() + CLAIM_MS;
		}, assigned);
	}
	assertClaim(value: Investigation, connectionId: string, generation: number) {
		if (
			value.connectionId !== connectionId || value.generation !== generation
			|| value.expiresAt <= this.now()
			|| !["running", "publishing"].includes(value.state)
		) fail("stale-claim");
	}
	renew(id: string, connectionId: string, generation: number, progress?: string) {
		return this.mutate(id, value => {
			this.assertClaim(value, connectionId, generation);
			value.expiresAt = this.now() + CLAIM_MS;
			if (progress !== undefined) value.progress = progress.slice(0, 2000);
		});
	}
	candidate(id: string, connectionId: string, generation: number, result: unknown) {
		let parsed = parseResult(result);
		return this.mutate(id, value => {
			this.assertClaim(value, connectionId, generation);
			// Completion must not fail on content, so the child document is proven here.
			investigationDocument(value.id, value.brief, parsed);
			value.candidate = parsed;
			value.state = "publishing";
		});
	}
	/**
	 * Promote the candidate and publish it as a child document in the same commit, so a ready card
	 * never links a child that is not there yet. A spike is promoted without a child.
	 */
	async complete(id: string, connectionId: string, generation: number) {
		for (let attempt = 0; attempt < 5; attempt++) {
			let current = await this.store.get(id);
			if (!current) fail("not-found");
			if (
				current.state === "completed" && current.connectionId === connectionId
				&& current.generation === generation
			) return current;
			this.assertClaim(current, connectionId, generation);
			if (!current.candidate) fail("missing-result");
			let value = structuredClone(current);
			let result = current.candidate;
			value.result = result;
			delete value.candidate;
			value.views = Object.fromEntries(result.views.map(view => [view.key, initialState(view)]));
			value.state = "completed";
			value.expiresAt = 0;
			delete value.claim;
			value.revision++;
			value.updatedAt = this.now();
			// A spike lands only as its inline callout; it never becomes a child document.
			if (value.spike) {
				if (!await this.store.save(value, current.revision, this.lease())) continue;
				this.#saved(current, value);
				return value;
			}
			let document = investigationDocument(value.id, value.brief, result);
			let saved = await this.store.publish(value, current.revision, {
				title: document.title,
				initial: await Plan.initial(document.source, undefined, document.title),
				now: new Date(value.updatedAt),
			}, this.lease());
			if (saved) {
				this.#saved(current, saved);
				return saved;
			}
		}
		fail("revision-conflict");
	}
	stop(
		id: string,
		state: Extract<InvestigationState, "failed" | "cancelled" | "interrupted">,
		progress = "",
		/** Checked against the current record inside the write, so a stale read cannot stop work. */
		allowed?: (value: Investigation) => void,
	) {
		return this.mutate(id, value => {
			if (["completed", "cancelled", "failed", "interrupted"].includes(value.state)) return;
			allowed?.(value);
			// Removing a proposal withdraws its requirement; stopping execution does not.
			if (state === "cancelled" && value.state === "requested") delete value.buildBlocker;
			value.state = state;
			value.progress = progress.slice(0, 2000);
			value.expiresAt = 0;
			delete value.claim;
			delete value.candidate;
		});
	}
	/**
	 * A connector's failure report. The claim is checked on the record each write attempt reads, so a
	 * report delayed past a retry cannot fail the next attempt; the same report again is a no-op.
	 * `failed` says whether this report is what failed it, as the write that landed read it.
	 */
	async failClaim(id: string, connectionId: string, generation: number, error: ClassifiedReason) {
		let progress = error.slice(0, 2000);
		let failed = false;
		let value = await this.mutate(id, value => {
			failed = false;
			if (
				value.state === "failed" && value.connectionId === connectionId
				&& value.generation === generation && value.progress === progress
			) return;
			this.assertClaim(value, connectionId, generation);
			value.state = "failed";
			value.progress = progress;
			value.expiresAt = 0;
			delete value.claim;
			delete value.candidate;
			failed = true;
		});
		return { value, failed };
	}
	/** Return settled, unfinished work to its card under the same identity; Run starts it again. */
	retry(id: string) {
		return this.mutate(id, value => {
			if (value.state === "requested") return;
			if (!["failed", "cancelled", "interrupted"].includes(value.state)) fail("invalid-state");
			value.state = "requested";
			value.progress = "";
			value.expiresAt = 0;
			delete value.connectionId;
			delete value.candidate;
		});
	}
	async recover(all = false, keeps: (value: StoredInvestigation) => boolean = () => false) {
		let interrupted = (value: StoredInvestigation) =>
			(value.state === "queued" && value.connectionId !== POOL_CHOICE && all
				|| ["running", "publishing"].includes(value.state)
					&& (all || value.expiresAt <= this.now())) && !keeps(value);
		for (let value of await this.store.active()) {
			if (!interrupted(value)) continue;
			await this.mutate(value.id, current => {
				if (!interrupted(current)) return;
				current.state = "interrupted";
				current.progress = "Connection interrupted. Authorize a new attempt to retry.";
				current.expiresAt = 0;
				delete current.claim;
				delete current.candidate;
			});
		}
	}
	select(id: string, actor: string, viewKey: string, raw: unknown) {
		let patch = selectionPatchSchema.parse(raw);
		let key = `selection:${actor}:${patch.mutationId}`;
		let digest = fingerprint({ viewKey, patch });
		return this.mutate(id, value => {
			if (Object.hasOwn(value.receipts, key)) {
				if (value.receipts[key] !== digest) fail("idempotency-conflict");
				return;
			}
			if (Object.keys(value.receipts).length >= 2048) fail("selection-limit");
			let view = value.result?.views.find(view => view.key === viewKey);
			let dataset = value.result?.datasets.find(dataset => dataset.key === view?.datasetKey);
			if (value.state !== "completed" || !view || !dataset) fail("not-ready");
			value.views[viewKey] = applySelection(value.views[viewKey], dataset, patch);
			value.receipts[key] = digest;
		});
	}
	decide(id: string, actor: { id: string; login: string }, raw: unknown) {
		let input = z.object({
			id: z.string().uuid(),
			view: z.string().min(1).max(64),
			revision: z.number().int().nonnegative(),
			conclusion: z.string().trim().min(1).max(4000),
			rationale: z.string().max(8000),
		}).strict().parse(raw);
		let key = `decision:${input.id}`;
		let digest = fingerprint({ actorId: actor.id, input });
		return this.mutate(id, value => {
			if (Object.hasOwn(value.receipts, key)) {
				if (value.receipts[key] !== digest) fail("idempotency-conflict");
				return;
			}
			if (value.decisions.length >= 100 || Object.keys(value.receipts).length >= 2048) {
				fail("decision-limit");
			}
			if (!value.result || !Object.hasOwn(value.views, input.view)) fail("not-ready");
			let state = value.views[input.view];
			if (state.revision !== input.revision) {
				fail(
					"selection-conflict",
					"Shared selections changed. Review them before recording a decision.",
				);
			}
			value.decisions.push({
				id: input.id,
				view: input.view,
				state: structuredClone(state),
				conclusion: input.conclusion,
				rationale: input.rationale,
				by: actor.login,
				userId: actor.id,
				at: this.now(),
			});
			value.receipts[key] = digest;
		});
	}
}
