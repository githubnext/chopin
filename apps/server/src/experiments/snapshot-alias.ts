import type { AliasCandidate } from "../snapshot-store/checkpoint-head";
import type {
	SnapshotChange,
	SnapshotGeneration,
	SnapshotRecordChange,
	SnapshotState,
	SnapshotView,
} from "../storage/model";
import { machineMayOf } from "./machine-may";

export function canPublishAlias(
	{ chain, state, machine, signerRevoked }: SnapshotView,
	document: string,
): boolean {
	return !signerRevoked && !!machine && machineMayOf(machine, document)
		&& !machine.snapshotSignerRevokedAt
		&& machine.snapshotMode?.chain === chain && machine.snapshotMode.kind === "image"
		&& state?.machineId === machine.id && state.chain === chain && !state.loss
		&& !state.aliasBlocked;
}

function sameRecord(
	head: SnapshotGeneration | undefined,
	expected: SnapshotGeneration | undefined,
): boolean {
	return head !== undefined && expected !== undefined && head.generation === expected.generation
		&& head.snapshotId === expected.snapshotId && head.manifestSha256 === expected.manifestSha256
		&& head.attestationFingerprint === expected.attestationFingerprint;
}

export function beginSnapshotAlias(
	view: SnapshotView,
	document: string,
	expected: SnapshotState,
	contentHash: string,
): SnapshotChange<boolean> {
	let { state, machine } = view;
	if (
		!canPublishAlias(view, document) || !state?.head || !machine || state.chain !== expected.chain
		|| !sameRecord(state.head, expected.head)
		|| (state.alias && state.alias.contentHash !== contentHash)
	) {
		return { result: false };
	}
	return {
		result: true,
		state: {
			...state,
			alias: {
				fromGeneration: state.head.generation,
				generation: state.head.generation + 2,
				machineId: machine.id,
				contentHash,
			},
		},
	};
}

export function finishSnapshotAlias(
	view: SnapshotView,
	document: string,
	expected: SnapshotState,
	read: AliasCandidate,
	now: number,
	fromMachine?: string,
): SnapshotRecordChange<"recorded" | "prior" | "unreachable" | "skipped" | "changed"> {
	let { state, chain, signerRevoked } = view;
	let intent = state?.alias;
	if (
		!state?.head || !intent || signerRevoked || state.chain !== chain || chain !== expected.chain
		|| !!state.loss && !state.loss.settled
		|| !sameRecord(state.head, expected.head) || intent.machineId !== expected.alias?.machineId
		|| intent.contentHash !== expected.alias.contentHash
		|| intent.generation !== expected.alias.generation
		|| (fromMachine !== undefined
			&& (intent.machineId !== fromMachine || !canPublishAlias(view, document)))
	) return { result: "changed" };
	if (read.kind === "prior" || read.kind === "unreachable") return { result: read.kind };
	let { alias: _, ...rest } = state;
	if (read.kind === "candidate") {
		// An alias records the head's files again under a new generation, never its memory image: that belongs
		// to the generation whose checkpoint the helper signed with it.
		let { memory: _memory, ...files } = state.head;
		return {
			result: "recorded",
			state: {
				...rest,
				head: {
					...files,
					generation: intent.generation,
					aliasedFrom: intent.fromGeneration,
					snapshotId: read.snapshotId,
					manifestSha256: read.manifestSha256,
					recordedAt: now,
				},
			},
		};
	}
	return {
		result: "skipped",
		state: {
			...rest,
			aliasBlocked: true,
			notices: [...rest.notices ?? [], {
				id: `snapshot-alias:${document}:${chain}:${intent.generation}`,
				text:
					"Chopin couldn't verify the restored files. It won't start the Planner without them. Reset the Planner to start again from the repository's base.",
			}],
		},
	};
}
