/**
 * Whether a waking Planner resumes the memory its runner saved, so its processes continue where they
 * stopped, or boots the saved disk instead. A memory image restores only on a runner built the same
 * way, under the same authority, from an image whose guest reseeds its random generator; anything else
 * boots the disk, which holds every file the turn wrote.
 */

import { z } from "zod";

import type { PlannerAuthority, RestoreCompatibility, SnapshotGeneration } from "../storage/model";

export type { PlannerAuthority, RestoreCompatibility };

/**
 * The version of the set of credential kinds a Planner launch is handed, recorded with each memory
 * image: change it when that set changes, and no image saved before resumes.
 */
export const PLANNER_CREDENTIAL_SET = "planner-v1";

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);

/** How a waking runner says its virtual machine is built, as a memory image must match it. */
export const restoreCompatibility = z.strictObject({
	cpuFeatures: sha256.nullable(),
	vmm: sha256,
	snapshotFormat: z.number().int().nonnegative(),
	firmware: sha256,
	toolsDisk: sha256.nullable(),
	devices: sha256,
	memoryBytes: z.number().int().positive(),
}) satisfies z.ZodType<RestoreCompatibility>;

/** Every field of `RestoreCompatibility`, in the order a mismatch is reported. */
export const RESTORE_COMPATIBILITY_FIELDS = [
	"cpuFeatures",
	"vmm",
	"snapshotFormat",
	"firmware",
	"toolsDisk",
	"devices",
	"memoryBytes",
] as const satisfies readonly (keyof RestoreCompatibility)[];

/** Every field of `PlannerAuthority`, in the order a change is reported. */
export const PLANNER_AUTHORITY_FIELDS = [
	"requester",
	"repositoryId",
	"credentialSet",
] as const satisfies readonly (keyof PlannerAuthority)[];

/** Why a wake boots the saved disk instead of resuming memory. */
export type DiskBootReason =
	| { code: "no-memory" }
	| { code: "other-document" }
	| { code: "not-terminal" }
	| { code: "consumed" }
	| { code: "keys-unavailable" }
	| { code: "rollback" }
	| { code: "quarantined" }
	| { code: "no-reseed" }
	| { code: "key-retired" }
	| { code: "different-runner"; field: (typeof RESTORE_COMPATIBILITY_FIELDS)[number] }
	| { code: "authority-unknown" }
	| { code: "authority-changed"; field: (typeof PLANNER_AUTHORITY_FIELDS)[number] };

export type ResumeDecision = { resume: "memory" } | { resume: "disk"; reason: DiskBootReason };

function disk(reason: DiskBootReason): ResumeDecision {
	return { resume: "disk", reason };
}

/**
 * Decides whether the waking runner of `document` resumes the memory image its head was saved with, or
 * boots the saved disk, and why. A rollback never asks (it starts from files), and a rollback's or an
 * alias's generation records no image. Memory resumes only when all of these hold, checked in this
 * order: there is an image; the document its checkpoint was signed for is `document`; it is terminal
 * (its VM never ran after it); the runner that saved it isn't quarantined; its guest reseeds on a
 * restore; its key version isn't retired; the waking runner matches every field of its compatibility
 * (a CPU profile not known on either side never matches); and the authority now is known and equal,
 * field for field, to the one it was saved under. The first that fails is the reason. Each
 * image restores once at most: the wake consumes it before its key goes out (`consumed` otherwise).
 */
export function memoryResume(input: {
	document: string;
	head: SnapshotGeneration | undefined;
	runner: RestoreCompatibility;
	authority: PlannerAuthority | undefined;
	quarantinedMachines: ReadonlySet<string>;
	retiredKeyVersions: ReadonlySet<number>;
}): ResumeDecision {
	let { head, authority } = input;
	let memory = head?.memory;
	if (!head || !memory) return disk({ code: "no-memory" });
	// Pre-129 snapshot_state rows lack config.bytes; fail closed and boot the disk.
	if (
		typeof memory.config?.bytes !== "number"
		|| !Number.isSafeInteger(memory.config.bytes)
		|| memory.config.bytes <= 0
	) return disk({ code: "no-memory" });
	if (memory.document !== input.document) return disk({ code: "other-document" });
	if (memory.terminal !== true) return disk({ code: "not-terminal" });
	if (input.quarantinedMachines.has(head.signerMachineId)) return disk({ code: "quarantined" });
	if (!memory.reseeds) return disk({ code: "no-reseed" });
	if (input.retiredKeyVersions.has(memory.keyVersion)) return disk({ code: "key-retired" });
	for (let field of RESTORE_COMPATIBILITY_FIELDS) {
		let saved = memory.compatibility[field];
		// A CPU that isn't known, on either side, never matches: no profile was pinned.
		let unknown = field === "cpuFeatures" && (saved === null || input.runner[field] === null);
		if (unknown || saved !== input.runner[field]) return disk({ code: "different-runner", field });
	}
	if (!authority) return disk({ code: "authority-unknown" });
	for (let field of PLANNER_AUTHORITY_FIELDS) {
		if (memory.authority[field] !== authority[field]) {
			return disk({ code: "authority-changed", field });
		}
	}
	return { resume: "memory" };
}
