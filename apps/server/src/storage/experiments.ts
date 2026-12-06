import type { RunInput } from "@chopin/experiment";
import type { Investigation } from "@chopin/experiment/records";
import type { InitialChannel, Lease } from "./model";
import { z } from "zod";

export const investigationClaimSchema = z.object({
	machineId: z.string().uuid(),
	tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();
export type InvestigationClaim = z.infer<typeof investigationClaimSchema>;
export type StoredInvestigation = Investigation & { claim?: InvestigationClaim };

/** The child document a completed investigation is published as. */
export type InvestigationChildInput = {
	title: string;
	initial: InitialChannel;
	now: Date;
};

export interface ExperimentStore {
	get(id: string): Promise<StoredInvestigation | undefined>;
	list(documentId: string): Promise<StoredInvestigation[]>;
	active(): Promise<StoredInvestigation[]>;
	/** The investigation a child document was published from. */
	published(childId: string): Promise<StoredInvestigation | undefined>;
	/**
	 * Revision-checked, writer-fenced replacement. An assigned machine must still hold its runner.
	 * A save that moves it from `requested` to `queued` keeps `attemptGeneration` with its attempt
	 * (`attemptGeneration`), none where it isn't given.
	 */
	save(
		value: StoredInvestigation,
		expected: number | undefined,
		lease: Lease,
		assigned?: InvestigationClaim,
		attemptGeneration?: number,
	): Promise<boolean>;
	/**
	 * When its latest attempt was asked for: the `updatedAt` of the save that moved it from
	 * `requested` to `queued` (Run, after a card or a Retry). None before any, or before this was kept.
	 */
	attemptAt(id: string): Promise<Date | undefined>;
	/**
	 * Its latest attempt, read at once: what it was asked for with (its `input`, which names who it
	 * runs for), when (`attemptAt`), and that person's sign-out generation then (`signOutGeneration`;
	 * none for an attempt asked for before this was kept). Undefined once it is gone.
	 */
	attempt(id: string): Promise<{ input?: RunInput; at?: Date; generation?: number } | undefined>;
	/**
	 * Save a completed investigation and create its child document in one fenced commit. A record
	 * that already links a child is returned unchanged; false means the revision changed. A spike
	 * lands only as its callout and is refused.
	 */
	publish(
		value: Investigation,
		expected: number,
		child: InvestigationChildInput,
		lease: Lease,
	): Promise<Investigation | false>;
}
