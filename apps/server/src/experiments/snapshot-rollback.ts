import { PLANNER_NAME } from "@chopin/protocol/planner-name";
import type { RollbackCandidate } from "../snapshot-store/checkpoint-head";
import type {
	SnapshotChange,
	SnapshotGeneration,
	SnapshotRecordChange,
	SnapshotState,
	SnapshotView,
} from "../storage/model";
import { canPublishAlias } from "./snapshot-alias";

/**
 * What asking to restore a saved point came to: `requested` (the next wake restores it), `current`
 * (it is the Planner's latest saved point already, and no other restore waits), `unknown` (no such
 * saved point of the document's current chain), or `busy` (a collection of its files, a lost
 * machine's last save, or a restore over an unaccepted save is under way: ask again shortly).
 */
export type RollbackAsked = "requested" | "current" | "unknown" | "busy";

/**
 * A person asks to restore the Planner's files to `target`, a generation of chain `targetChain` as
 * Chopin recorded it. The next wake restores it and records it again as the next generation, so
 * every later saved point stays restorable too; a later request replaces an earlier one, and asking
 * for the latest saved point withdraws one waiting.
 */
export function requestRollback(
	{ chain, state, collecting }: SnapshotView,
	targetChain: string,
	target: SnapshotGeneration,
): SnapshotChange<RollbackAsked> {
	if (
		!state?.head || state.chain !== chain || targetChain !== chain
		|| target.generation > state.head.generation
	) return { result: "unknown" };
	if (collecting || (state.loss && !state.loss.settled) || state.alias || state.aliasBlocked) {
		return { result: "busy" };
	}
	if (target.generation === state.head.generation) {
		if (!state.rollback) return { result: "current" };
		let { rollback: _, ...rest } = state;
		return { result: "current", state: rest };
	}
	return {
		result: "requested",
		state: { ...state, rollback: { record: structuredClone(target) } },
	};
}

function sameRecord(a: SnapshotGeneration | undefined, b: SnapshotGeneration | undefined) {
	return a !== undefined && b !== undefined && a.generation === b.generation
		&& a.snapshotId === b.snapshotId && a.manifestSha256 === b.manifestSha256
		&& a.attestationFingerprint === b.attestationFingerprint;
}

/** A saved point's time as Chat shows it: `2026-12-06 10:42 UTC`. */
function savedAt(recordedAt: number) {
	return `${new Date(recordedAt).toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/**
 * Records the restore the waking machine published (`read`): the store's head, read after it says it
 * published it, that holds exactly the saved point asked for (its content and signed record) as the
 * next generation. `changed` where the request, the head or the machine moved since `expected` was
 * read; `skipped` where the store holds something else, which ends the request with a notice.
 */
export function finishRollback(
	view: SnapshotView,
	document: string,
	expected: SnapshotState,
	read: RollbackCandidate,
	now: number,
): SnapshotRecordChange<"recorded" | "unreachable" | "skipped" | "changed"> {
	let { state, chain, signerRevoked, collecting } = view;
	let intent = state?.rollback;
	if (
		!state?.head || !intent || signerRevoked || collecting || state.chain !== chain
		|| chain !== expected.chain || !canPublishAlias(view, document)
		|| !sameRecord(state.head, expected.head)
		|| !sameRecord(intent.record, expected.rollback?.record)
	) return { result: "changed" };
	if (read.kind === "unreachable") return { result: "unreachable" };
	let { rollback: _, ...rest } = state;
	if (read.kind !== "candidate") {
		return {
			result: "skipped",
			state: {
				...rest,
				notices: [...rest.notices ?? [], {
					id: `snapshot-rollback:${document}:${chain}:${intent.record.generation}`,
					text:
						`Chopin couldn't verify the restored files, so ${PLANNER_NAME} continues from its latest saved point. Ask again to restore the earlier one.`,
				}],
			},
		};
	}
	// The restored saved point starts from its files: its memory image, if any, never comes with it, so no later
	// wake resumes processes from before the restore.
	let { memory: _memory, ...restored } = intent.record;
	return {
		result: "recorded",
		state: {
			...rest,
			head: {
				...restored,
				generation: read.generation,
				aliasedFrom: intent.record.generation,
				snapshotId: read.snapshotId,
				manifestSha256: read.manifestSha256,
				recordedAt: now,
			},
			notices: [...rest.notices ?? [], {
				id: `snapshot-rollback:${document}:${chain}:${read.generation}`,
				text:
					`${PLANNER_NAME}'s files were restored to saved point ${intent.record.generation}, from ${
						savedAt(intent.record.recordedAt)
					}. Later saved points are kept.`,
			}],
		},
	};
}
