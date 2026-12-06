import type { UnsavedThing } from "@chopin/protocol/reasons";
import { snapshotId, type StoreCheckpointHead } from "../snapshot-store/checkpoint-head";
import type {
	PlannerRecord,
	SnapshotBase,
	SnapshotChange,
	SnapshotGeneration,
	SnapshotState,
	SnapshotView,
} from "../storage/model";
import { machineMayOf } from "./machine-may";
import { trustedKeys } from "./pool-signed";
import { type Checkpoint, verifyCheckpoint } from "./snapshot-checkpoint";

export type CheckpointReport = {
	generation?: number;
	attestation?: unknown;
	snapshot?: string | null;
	/** The SHA-256 of the reported generation's manifest, as Chopin read it from the store. */
	manifestSha256?: string;
};

function record(
	checkpoint: Checkpoint,
	machineId: string,
	now: number,
	snapshot: string,
	manifestSha256: string,
): SnapshotGeneration {
	let { document: _, chain: _chain, ...fields } = checkpoint;
	return {
		...fields,
		signerMachineId: machineId,
		recordedAt: now,
		snapshotId: snapshot,
		manifestSha256,
	};
}

export function acknowledgeSnapshot(
	{ chain, state, machine, collecting }: SnapshotView,
	document: string,
	report: CheckpointReport & {
		turn: string;
		session?: string;
		flushed?: boolean;
		late?: true;
		/** What the client named as not saved, kept for its Planner's own latest turn alone. */
		omitted?: UnsavedThing[];
	},
	now: number,
): SnapshotChange<boolean> {
	let { generation, turn, session, flushed = true } = report;
	if (
		!machine || !machineMayOf(machine, document) || machine.plannerTurn === undefined
		|| machine.snapshotMode?.chain !== chain
	) return { result: false };
	let jobs = machine.plannerJobs ?? {};
	let latest = !report.late
		&& turn === (session === undefined ? machine.plannerTurnId : jobs[session]);
	let image = machine.snapshotMode.kind === "image";
	if (!latest && (!image || !flushed)) return { result: false };
	// What its Planner said it couldn't save stays with it: a job's or a late report changes none of
	// it; its own latest turn's word replaces it, and a save of that turn clears it.
	let planner: PlannerRecord = {
		plannerTurn: machine.plannerTurn,
		...(machine.plannerTurnId === undefined ? {} : { plannerTurnId: machine.plannerTurnId }),
		...(machine.plannerSaved === undefined ? {} : { plannerSaved: machine.plannerSaved }),
		plannerJobs: { ...jobs },
		...(machine.plannerUnsaved?.length ? { plannerUnsaved: machine.plannerUnsaved } : {}),
	};
	let own = latest && session === undefined;
	let unsaved = (): SnapshotChange<boolean> => {
		if (!own) return { result: false };
		let { plannerUnsaved: _said, ...kept } = planner;
		return {
			result: false,
			planner: {
				...kept,
				plannerSaved: false,
				...(report.omitted?.length ? { plannerUnsaved: report.omitted } : {}),
			},
		};
	};
	if (!flushed) return unsaved();
	if (!image) {
		if (session === undefined) {
			planner.plannerSaved = true;
			delete planner.plannerUnsaved;
		} else delete planner.plannerJobs?.[session];
		return { result: true, planner };
	}
	if (
		!machine.helperPublicKey || machine.snapshotSignerRevokedAt || state?.machineId !== machine.id
		|| state.chain !== chain || state.loss || state.alias || state.aliasBlocked
	) return { result: false };
	if (generation === undefined) return unsaved();
	let head = state.head;
	let issued = state.issuedTurns ?? [];
	let index = issued.findIndex(entry =>
		entry.turn === turn
		&& (report.late && entry.session === undefined || entry.session === session)
	);
	let next = generation === (head?.generation ?? 0) + 1;
	if (!latest && (!next || index === -1 || turn === head?.turn)) return { result: false };
	// A new head needs a turn Chopin gave this lease, and the manifest Chopin read for it.
	let locator = snapshotId.safeParse(report.snapshot);
	if (next && (index === -1 || !locator.success || !report.manifestSha256)) return unsaved();
	if (
		!next
		&& (head?.generation !== generation || head.signerMachineId !== machine.id
			|| head.turn !== turn)
	) {
		return unsaved();
	}
	// No generation is recorded while the document's saved files are being collected.
	if (next && collecting) return { result: false };
	let checkpoint = verifyCheckpoint(report.attestation, machine.helperPublicKey, {
		document,
		chain,
		generation,
		baseId: state.baseId,
		turn,
	}, now);
	if (!checkpoint || (!next && head?.digest !== checkpoint.digest)) return unsaved();
	if (session === undefined) {
		planner.plannerSaved = true;
		delete planner.plannerUnsaved;
	} else delete planner.plannerJobs?.[session];
	return {
		result: true,
		...(latest ? { planner } : {}),
		...(next
			? {
				state: {
					...withoutFork(state),
					head: record(checkpoint, machine.id, now, locator.data!, report.manifestSha256!),
					issuedTurns: index === -1 ? [] : issued.slice(index + 1),
				},
			}
			: {}),
	};
}

/**
 * A state whose chain recorded its first generation: a fork it started from another document's saved
 * point ends there, its objects now in this document's own prefix, and is kept only as what it was.
 */
function withoutFork(state: SnapshotState): SnapshotState {
	if (!state.fork) return state;
	let { fork, ...rest } = state;
	return { ...rest, forkedFrom: { document: fork.document, generation: fork.record.generation } };
}

export function storeIssuedSnapshotTurn(
	view: SnapshotView,
	document: string,
	issued: { turn: string; session?: string },
): SnapshotChange<undefined> {
	let { state, chain, machine } = view;
	if (
		!machine || !machineMayOf(machine, document) || machine.snapshotMode?.kind !== "image"
		|| machine.snapshotMode.chain !== chain || state?.machineId !== machine.id
		|| state.chain !== chain
		|| state.loss || state.alias || state.aliasBlocked
	) return { result: undefined };
	return {
		result: undefined,
		state: { ...state, issuedTurns: [...state.issuedTurns ?? [], issued].slice(-64) },
	};
}

export type SnapshotWakeBase = Pick<
	SnapshotBase,
	"id" | "repositoryId" | "digest" | "machineId" | "contentId" | "rawSha256" | "compactSha256"
>;

export type SnapshotWake =
	| {
		kind: "ready";
		chain: string;
		generation: number;
		digest: string;
		helperKeyId: string;
		turn?: string;
		/**
		 * A person asked to restore the saved point `generation` names: it is restored and published as
		 * the generation after `head`, Chopin's latest.
		 */
		rollback?: { head: number };
		/**
		 * The Planner starts from saved point `generation` of chain `chain` of another document,
		 * `document`: its disk only, read from that document's files, whose digest the record names at
		 * this chain's generation 0.
		 */
		fork?: { document: string; chain: string; generation: number };
	}
	| { kind: "pending" | "revoked" | "changed" | "legacy" | "reset" };

export function prepareSnapshotWake(
	{ chain, state, machine, priorLeaseActive, signerRevoked, collecting, basePinnable }:
		SnapshotView,
	document: string,
	base: SnapshotWakeBase,
): SnapshotChange<SnapshotWake> {
	if (signerRevoked || machine?.snapshotSignerRevokedAt) return { result: { kind: "revoked" } };
	if (
		!machine?.helperPublicKey || !machineMayOf(machine, document) || priorLeaseActive
	) return { result: { kind: "changed" } };
	if (machine.snapshotMode?.chain === chain && machine.snapshotMode.kind === "legacy") {
		return { result: { kind: "legacy" } };
	}
	let notices = state?.notices;
	if (state?.chain !== chain) state = undefined;
	// Nothing is handed out while the document's saved files are being collected, and a new chain is
	// pinned only to its repository's current base while its bases aren't being collected.
	if (collecting || (!state && basePinnable === false)) return { result: { kind: "pending" } };
	if (state?.machineId === machine.id && state.loss) return { result: { kind: "changed" } };
	if (state?.loss && !state.loss.settled) return { result: { kind: "pending" } };
	if (state && state.baseId !== base.id) return { result: { kind: "changed" } };
	let [helperKeyId] = trustedKeys([machine.helperPublicKey]).keys();
	// A saved point a person asked to restore is what this wake restores, then publishes as the next
	// generation.
	let restore = state?.head && state.rollback?.record;
	// Another document's saved point a fork starts from, until this chain records its first generation:
	// its disk, at this chain's generation 0.
	let fork = !state?.head ? state?.fork : undefined;
	return {
		result: {
			kind: "ready",
			chain,
			generation: restore?.generation ?? state?.head?.generation ?? 0,
			digest: restore?.digest ?? state?.head?.digest ?? fork?.record.digest ?? base.digest,
			...(restore ? { turn: restore.turn } : state?.head ? { turn: state.head.turn } : {}),
			helperKeyId: helperKeyId!,
			...(restore ? { rollback: { head: state!.head!.generation } } : {}),
			...(fork
				? {
					fork: { document: fork.document, chain: fork.chain, generation: fork.record.generation },
				}
				: {}),
		},
		...(machine.snapshotMode?.chain === chain ? {} : { mode: "image" }),
		...(state?.machineId === machine.id ? {} : {
			state: {
				chain,
				machineId: machine.id,
				baseId: base.id,
				baseContent: {
					id: base.contentId,
					rawSha256: base.rawSha256,
					compactSha256: base.compactSha256,
				},
				...(notices?.length ? { notices } : {}),
				...(state?.head ? { head: state.head } : {}),
				...(state?.rollback ? { rollback: state.rollback } : {}),
				...(state?.fork ? { fork: state.fork } : {}),
				...(state?.forkedFrom ? { forkedFrom: state.forkedFrom } : {}),
			},
		}),
	};
}

export function markSnapshotLoss(
	{ chain, state, machine }: SnapshotView,
	now: number,
): SnapshotChange<boolean> {
	if (
		!machine || machine.snapshotMode?.kind !== "image" || machine.snapshotMode.chain !== chain
		|| state?.machineId !== machine.id || state.chain !== chain
	) {
		return { result: false };
	}
	if (state.loss) return { result: true };
	let jobs = Object.values(machine.plannerJobs ?? {});
	let turn = machine.plannerTurnId;
	return {
		result: true,
		state: {
			...state,
			loss: {
				at: now,
				...(turn === undefined || machine.plannerSaved ? {} : { turn }),
				...(jobs.length ? { jobs } : {}),
				...(machine.plannerSaved && !jobs.length ? { settled: true } : {}),
			},
		},
	};
}

export function resolveSnapshotLoss(
	{ chain, state, machine, collecting }: SnapshotView,
	document: string,
	expected: SnapshotState,
	read: StoreCheckpointHead,
	now: number,
): SnapshotChange<"adopted" | "skipped" | "pending" | "changed"> {
	let lost = state?.loss;
	if (
		!state || !lost || lost.settled || state.chain !== chain || chain !== expected.chain
		|| state.machineId !== expected.machineId || lost.at !== expected.loss?.at
		|| state.head?.generation !== expected.head?.generation
	) return { result: "changed" };
	if ((read.kind === "unreachable" && !machine?.snapshotSignerRevokedAt) || collecting) {
		return { result: "pending" };
	}
	let head = state.head;
	let signed =
		read.kind === "candidate" && machine?.id === state.machineId && machine.helperPublicKey
			&& !machine.snapshotSignerRevokedAt
			? verifyCheckpoint(read.attestation, machine.helperPublicKey, {
				document,
				chain,
				generation: (head?.generation ?? 0) + 1,
				baseId: state.baseId,
			}, now)
			: undefined;
	// Only a turn Chopin gave this lease is adopted, as only one is acknowledged while it lives.
	let checkpoint = signed && state.issuedTurns?.some(issued => issued.turn === signed.turn)
		? signed
		: undefined;
	let unfinished = [lost.turn, ...lost.jobs ?? []].filter(turn => turn !== undefined);
	let missingWork = !checkpoint || !unfinished.length
		|| unfinished.some(turn => turn !== checkpoint.turn);
	let nextHead = checkpoint && read.kind === "candidate"
		? record(checkpoint, state.machineId, now, read.snapshotId, read.manifestSha256)
		: head;
	let when = nextHead && new Date(nextHead.recordedAt).toISOString().slice(0, 16).replace("T", " ");
	let notice = missingWork
		? `This Planner's latest file changes couldn't be recovered. ${
			when
				? `It continues from the saved point at ${when} UTC.`
				: "It has no saved point to restore."
		}`
		: undefined;
	return {
		result: checkpoint ? "adopted" : "skipped",
		state: {
			...state,
			...(nextHead ? { head: nextHead } : {}),
			...(notice
				? {
					notices: [...state.notices ?? [], {
						id: `snapshot-loss:${state.machineId}`,
						text: notice,
					}],
				}
				: {}),
			loss: { ...lost, settled: true },
		},
	};
}
