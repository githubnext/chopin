import { machineMayOf } from "../experiments/machine-may";

import type { MachineMay } from "../experiments/machine-may";
import type { StorageAdapter } from "../storage/port";

/**
 * A stand-in for the connector routes' gate, for a test with no routes: `MachineMay` as storage
 * alone decides it (`machineMayOf`). It knows no runner state, so inside a runner's spend window it
 * still says yes where the routes' gate says no.
 */
export function storedMachineMay(machines: Pick<StorageAdapter["machines"], "get">): MachineMay {
	return async (machine, _purpose, documentId, requester) =>
		machineMayOf(
			typeof machine === "string" ? await machines.get(machine) : machine,
			documentId,
			requester,
		);
}

/**
 * The stand-in gate for a test's Planner holds: storage's (`storedMachineMay`) where its storage
 * keeps machines; else every machine may, as nothing knows one.
 */
export function holdsMachineMay(
	storage: { machines?: Pick<StorageAdapter["machines"], "get"> },
): MachineMay {
	let machines = storage.machines;
	return machines ? storedMachineMay(machines) : async () => true;
}
