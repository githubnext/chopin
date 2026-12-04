import { runnerKey } from "./runner-key";

/** What deciding whether a machine holds a launch reads of it. */
export type HeldMachine = {
	pool: boolean;
	revoked: boolean;
	spent: boolean;
	/** The key of the runner the machine is leased as, if any. */
	leaseKey: string | undefined;
};

/**
 * Whether a machine may hold credentials for `userId`'s launch of `documentId` now: none for an
 * unknown machine; a person's machine as its own checks decide; a pool machine only while it is
 * leased as that launch's runner (`runnerKey`), and never once it is spent, revoked or unleased.
 */
export function runnerHoldsOf(
	machine: HeldMachine | undefined,
	documentId: string,
	userId: string,
): boolean {
	if (machine === undefined) return false;
	if (!machine.pool) return true;
	if (machine.revoked || machine.spent || machine.leaseKey === undefined) return false;
	return machine.leaseKey === runnerKey(documentId, userId);
}
