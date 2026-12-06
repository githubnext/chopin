import type { Investigation } from "@chopin/experiment/records";
import type { InitialChannel, Lease } from "./model";
import { z } from "zod";

export const investigationClaimSchema = z.object({
	machineId: z.string().uuid(),
	tokenHash: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();
export type InvestigationClaim = z.infer<typeof investigationClaimSchema>;
export type StoredInvestigation = Investigation & { claim?: InvestigationClaim };

/**
 * An investigation and its latest Run's stamp, read at once. A Run moves it from requested to
 * queued, by whichever release writes it: `run` is its claim count (`generation`) then, so claims
 * after it, and only those, are that Run's. `at` is when the Run was asked for, and `generation`
 * its person's sign-out generation then; none for a Run written by a release that keeps none.
 */
export type InvestigationAttempt = {
	value: StoredInvestigation;
	at?: Date;
	generation?: number;
	run?: number;
};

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
	 * It, as `get` reads it, with its latest Run's stamp in the same read (`InvestigationAttempt`).
	 * Undefined once it is gone.
	 */
	attempt(id: string): Promise<InvestigationAttempt | undefined>;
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
