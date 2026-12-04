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
 * Storage's side of whether a machine may hold credentials for `userId`'s launch of `documentId`:
 * none for an unknown machine; a person's machine as its own checks decide; a pool machine only
 * while storage has it leased as that launch's runner (`runnerKey`), and not spent, revoked or
 * unleased. Storage hears of a spend last, after its credentials are revoked, so this is never the
 * whole decision for a pool machine: the runner state machine's `holds` is asked too.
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
