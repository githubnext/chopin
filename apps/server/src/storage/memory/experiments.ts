import { investigationSchema } from "@chopin/experiment/records";
import type { Investigation } from "@chopin/experiment/records";
import { deterministicChannelId } from "../../channels/id";
import {
	type ExperimentStore,
	type InvestigationChildInput,
	type InvestigationClaim,
	investigationClaimSchema,
	type StoredInvestigation,
} from "../experiments";
import type { ChannelRecord, CreateChannel, Lease } from "../model";
import { conflict, missing } from "../errors";
import { restoredInvestigation } from "../../experiments/reasons";

/** A saved record as the store reads it back, as Postgres's does (`restoredInvestigation`). */
function restored(value: StoredInvestigation): StoredInvestigation {
	let { claim, ...record } = structuredClone(value);
	return { ...restoredInvestigation(record), ...(claim ? { claim } : {}) };
}

export class MemoryExperimentStore implements ExperimentStore {
	#records = new Map<string, StoredInvestigation>();
	/** When each one's latest attempt was asked for (`attemptAt`). */
	#attempts = new Map<string, number>();
	/** Its person's sign-out generation as each one's latest attempt was asked for. */
	#attemptGenerations = new Map<string, number>();
	/** Each one's claim count as its latest Run was asked for (`InvestigationAttempt.run`). */
	#attemptRuns = new Map<string, number>();
	constructor(
		private options: {
			exists: (id: string) => boolean;
			active: (id: string) => boolean;
			fence: (lease: Lease) => void;
			runnerHolds: (documentId: string, claim: InvestigationClaim) => boolean;
			channel: (id: string) => ChannelRecord | undefined;
			createChannel: (input: CreateChannel) => ChannelRecord;
		},
	) {}
	async get(id: string) {
		let value = this.#records.get(id);
		return value && this.options.exists(value.documentId) ? restored(value) : undefined;
	}
	async list(documentId: string) {
		if (!this.options.exists(documentId)) return [];
		return [...this.#records.values()].filter(value => value.documentId === documentId)
			.sort((a, b) => b.createdAt - a.createdAt).slice(0, 100).map(restored);
	}
	async published(childId: string) {
		let value = [...this.#records.values()].find(item => item.childId === childId);
		return value && this.options.exists(value.documentId) ? restored(value) : undefined;
	}
	/** Investigations of these documents, or that published one of them, go with them. */
	deleteChannels(ids: ReadonlySet<string>) {
		for (let [id, value] of this.#records) {
			if (ids.has(value.documentId) || value.childId && ids.has(value.childId)) {
				this.#records.delete(id);
			}
		}
	}
	async active() {
		return [...this.#records.values()].filter(value =>
			this.options.exists(value.documentId)
			&& ["queued", "running", "publishing"].includes(value.state)
		)
			.map(restored);
	}
	async save(
		value: StoredInvestigation,
		expected: number | undefined,
		lease: Lease,
		assigned?: InvestigationClaim,
		attemptGeneration?: number,
	) {
		this.options.fence(lease);
		if (assigned && !this.options.runnerHolds(value.documentId, assigned)) return false;
		if (!this.options.exists(value.documentId)) throw missing("experiment document not found");
		if (
			!this.options.active(value.documentId)
			&& !["failed", "cancelled", "interrupted"].includes(value.state)
		) throw conflict("experiment document archived");
		let previous = this.#records.get(value.id);
		if (previous?.revision !== expected) return false;
		if (
			value.revision !== (expected === undefined ? 0 : expected + 1)
			|| previous && previous.documentId !== value.documentId
		) throw conflict("invalid experiment revision");
		let { claim, ...record } = value;
		this.#records.set(value.id, {
			...structuredClone(investigationSchema.parse(record)),
			...(claim ? { claim: investigationClaimSchema.parse(claim) } : {}),
		});
		// Back to requested, its last Run's generation is forgotten, as PostgreSQL forgets it.
		if (value.state === "requested") this.#attemptGenerations.delete(value.id);
		if (previous?.state === "requested" && value.state === "queued") {
			this.#attempts.set(value.id, value.updatedAt);
			this.#attemptRuns.set(value.id, value.generation);
			if (attemptGeneration === undefined) this.#attemptGenerations.delete(value.id);
			else this.#attemptGenerations.set(value.id, attemptGeneration);
		}
		return true;
	}
	/** The investigations whose claim names `machineId`, in any state, with when each was last asked for. */
	claimedOn(machineId: string): Array<{ id: string; state: string; attemptAt?: Date }> {
		return [...this.#records.values()].filter(value => value.claim?.machineId === machineId).map(
			value => {
				let at = this.#attempts.get(value.id);
				return {
					id: value.id,
					state: value.state,
					...(at === undefined ? {} : { attemptAt: new Date(at) }),
				};
			},
		);
	}
	async attemptAt(id: string) {
		let at = this.#attempts.get(id);
		return at === undefined ? undefined : new Date(at);
	}
	async attempt(id: string) {
		// Read in one turn, as PostgreSQL reads it in one statement: no write lands between the record
		// and its stamp.
		let stored = this.#records.get(id);
		if (!stored || !this.options.exists(stored.documentId)) return undefined;
		let value = restored(stored);
		let at = this.#attempts.get(id);
		let generation = this.#attemptGenerations.get(id);
		let run = this.#attemptRuns.get(id);
		return {
			value,
			...(at === undefined ? {} : { at: new Date(at) }),
			...(generation === undefined ? {} : { generation }),
			...(run === undefined ? {} : { run }),
		};
	}
	async publish(
		value: Investigation,
		expected: number,
		child: InvestigationChildInput,
		lease: Lease,
	): Promise<Investigation | false> {
		if (
			value.revision !== expected + 1 || value.state !== "completed" || !value.result
			|| value.spike
		) {
			throw conflict("invalid experiment publication");
		}
		this.options.fence(lease);
		let channel = this.options.channel(value.documentId);
		if (!channel) throw missing("experiment document not found");
		let current = this.#records.get(value.id);
		if (!current || current.documentId !== value.documentId) throw missing("experiment not found");
		if (current.childId) return structuredClone(current);
		if (current.revision !== expected) return false;
		if (channel.archivedAt) throw conflict("experiment document archived");
		// A child document never holds investigations, so it never publishes one either.
		if (channel.parentChannelId) throw conflict("experiment document is a child");
		let saved = investigationSchema.parse({
			...value,
			childId: deterministicChannelId(channel.repositoryId, `investigation:${value.id}`),
		});
		this.options.createChannel({
			id: saved.childId!,
			repositoryId: channel.repositoryId,
			repositoryOwner: channel.repositoryOwner,
			repositoryName: channel.repositoryName,
			parentChannelId: value.documentId,
			title: child.title,
			createdBy: value.requester,
			now: child.now,
			initial: child.initial,
		});
		this.#records.set(saved.id, structuredClone(saved));
		return saved;
	}
}
