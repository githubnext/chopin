import { useEffect, useState, useSyncExternalStore } from "react";
import { InvestigationCard, SidecarCard } from "@chopin/editor";
import type { ExperimentStore } from "./store";
import { ItemDecisions } from "./evidence";
import type { InvestigationChild, InvestigationState } from "@chopin/experiment/records";
import { AI_ACCOUNTS_PATH, noAiAccountRun } from "@chopin/protocol/ai-credentials";
import { navigateTo } from "../chat/navigate";
import { NO_MACHINE } from "../build-model";
import { runEnded } from "../run-ended";
import { SessionStatusView } from "../session-status-view";
import type { SessionStatus } from "../session-status";

const ACTIVE: ReadonlySet<InvestigationState> = new Set(["queued", "running", "publishing"]);
const SETTLED: ReadonlySet<InvestigationState> = new Set(["failed", "cancelled", "interrupted"]);

/** Plain copy for a refused card action; unknown refusals keep the server's words. */
const REFUSALS: Record<string, string> = {
	"document-archived": "This document is archived.",
	"document-locked": "This document is locked while it builds.",
	"repository-forbidden": "You need push access to this repository.",
	"invalid-state": "This investigation has already started or ended.",
	"connection-forbidden": "No machine can run this investigation.",
	"connection-unavailable": "Its session’s machine disconnected. Retry to run it on another.",
	"workspace-busy": "Its machine is busy. Try again once it’s free.",
	"child-document": "Investigations start only in a top-level document.",
	"no-workspace": `${NO_MACHINE}.`,
};

/** The freshest state this browser knows, from the list or a loaded record. */
function latest(store: ExperimentStore, id: string) {
	let summary = store.items.find(item => item.id === id);
	let value = store.get(id);
	if (!summary) return value;
	return value && value.revision > summary.revision ? value : summary;
}

/**
 * Whether a document may drop this investigation's card. Only stopped or failed work can go:
 * a ready card is withdrawn first, and a completed one stays as the link to its child
 * document. The server applies the same rule.
 */
export function removableInvestigation(store: ExperimentStore, id: string): boolean {
	let state = latest(store, id)?.state;
	return !!state && SETTLED.has(state) && !latest(store, id)?.buildBlocker;
}

/** The inline card for one investigation, placed in the document by its id. */
export function InvestigationReference(
	{ store, id, userId, canEdit, locked, onRemove, onOpen, onApply, placement }: {
		store: ExperimentStore;
		/** Where the document's session stands while this waits for a machine, as Chat's strip says it. */
		placement?: SessionStatus;
		id: string;
		userId: string;
		canEdit: boolean;
		locked: boolean;
		onRemove?: () => void;
		onApply?: () => Promise<unknown>;
		/** Open the child document a completed investigation was published as. */
		onOpen?: (child: InvestigationChild, opener: HTMLElement) => void;
	},
) {
	useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
	let [busy, setBusy] = useState(false);
	let [error, setError] = useState("");
	let summary = store.items.find(item => item.id === id);
	let item = store.get(id);
	let current = latest(store, id);
	let revision = summary?.revision;
	useEffect(() => {
		if (!store.get(id) || revision !== undefined && store.get(id)!.revision < revision) {
			void store.load(id);
		}
	}, [store, id, revision]);
	async function act(action: () => Promise<unknown>) {
		setBusy(true);
		setError("");
		try {
			await action();
		} catch (error) {
			let message = String((error as Error).message);
			setError(REFUSALS[message] ?? message);
		} finally {
			setBusy(false);
		}
	}
	let state = current?.state;
	let brief = current?.brief;
	if (!state || !brief) {
		return (
			<SidecarCard label="Investigation">
				<p role="status" className="m-0 text-sm text-text-tertiary">
					{store.error ? "Investigation unavailable" : "Loading investigation…"}
				</p>
			</SidecarCard>
		);
	}
	let stoppable = ACTIVE.has(state) && item?.input?.authorizer === userId;
	let child = state === "completed" ? item?.child : undefined;
	// A completed record loaded without a child has lost its document; say so plainly.
	let orphaned = state === "completed" && !!item && item.revision >= (revision ?? 0) && !child;
	return (
		<InvestigationCard
			brief={brief}
			busy={busy}
			canEdit={canEdit && (stoppable || !locked)}
			error={error}
			id={id}
			notice={
				<>
					{state === "queued" && placement && (
						<SessionStatusView density="line" status={placement} />
					)}
					{current?.buildBlocker && (
						<p className="m-0 text-sm text-text-secondary">
							<strong>Required before building:</strong> {current.buildBlocker}
						</p>
					)}
					{current?.buildBlocker && state === "completed" && (
						<p className="m-0 text-sm text-text-secondary">Apply the findings before building.</p>
					)}
					{state === "completed" && current?.buildBlocker && onApply && canEdit && (
						<div>
							<button
								className="btn btn-xs btn-outline"
								disabled={busy || locked}
								onClick={() => void act(onApply)}
								type="button"
							>
								Apply findings
							</button>
						</div>
					)}
					{state === "failed" && noAiAccountRun(current?.progress)
						&& (item?.input?.authorizer ?? item?.requester) === userId && (
						<div>
							<a
								className="btn btn-xs btn-outline"
								href={AI_ACCOUNTS_PATH}
								onClick={event => {
									if (
										event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey
										|| event.altKey
									) return;
									event.preventDefault();
									navigateTo(AI_ACCOUNTS_PATH);
								}}
							>
								Open AI accounts
							</a>
						</div>
					)}
					{orphaned && (
						<p className="m-0 text-sm text-text-secondary">
							Its published document is no longer available.
						</p>
					)}
				</>
			}
			onOpen={child && onOpen ? opener => onOpen(child, opener) : undefined}
			onRemove={canEdit && onRemove && state === "requested"
				? () =>
					void act(async () => {
						// Withdraw the record before its card leaves, so nothing is left unplaced.
						await store.action(id, "cancel", {});
						onRemove();
					})
				: canEdit && onRemove && removableInvestigation(store, id)
				? onRemove
				: undefined}
			onRetry={canEdit && SETTLED.has(state)
				? () => void act(() => store.action(id, "retry", {}))
				: undefined}
			onRun={canEdit && state === "requested"
				? () => void act(() => store.action(id, "run", {}))
				: undefined}
			onStop={canEdit && stoppable
				? () => void act(() => store.action(id, "cancel", {}))
				: undefined}
			progress={state === "failed" ? runEndedProgress(current?.progress) : current?.progress}
			ready={child && {
				title: child.title,
				summary: child.summary,
				views: item?.result?.views.length ?? 0,
			}}
			state={state}
		>
			{child && item && <ItemDecisions store={store} item={item} canEdit={canEdit && !locked} />}
		</InvestigationCard>
	);
}

/**
 * What a failed investigation's card says of why it ended: in a session's words where Chopin knows
 * why, with that Retry runs it again, and otherwise as its run said.
 */
function runEndedProgress(progress: string | undefined): string | undefined {
	let ended = runEnded(progress);
	return ended
		? `${ended.charAt(0).toUpperCase()}${ended.slice(1)}. Retry to run it again.`
		: progress;
}
