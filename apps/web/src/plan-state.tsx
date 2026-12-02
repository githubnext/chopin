import { Badge } from "@chopin/visuals";
import { LoaderIcon, PullRequestDraftIcon, PullRequestOpenIcon } from "@chopin/icons";
import { useTransitionPresence } from "@chopin/editor/transition-presence";
import { useId, useRef, useState } from "react";

import { ApiError } from "./api";
import { motionImmediately } from "./motion-input";
import { NavigationDialog } from "./navigation-dialog";
import { planStatePrompt, planStateRefusal } from "./plan-state-model";
import { TerminalAlert } from "./terminal-alert";
import "./plan-state.css";

import type { ReactNode, RefObject } from "react";
import type { ImplementationSnapshot, PlanStateView } from "@chopin/protocol/implementation";
import type { NavigationDialogMotion } from "./navigation-dialog";
import type { PlanState, PlanStateLook } from "./plan-state-model";

/**
 * A member marks the plan ready or converts it to a draft, at the revision they see. One press
 * keeps one `idempotencyKey` through its retries, so a retry the server already applied changes
 * nothing.
 */
export async function setPlanState(
	room: string,
	state: PlanState,
	revision: number,
	idempotencyKey: string,
): Promise<PlanStateView> {
	let result = await fetch(`/api/channels/${encodeURIComponent(room)}/plan-state`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ state, revision, idempotencyKey }),
	});
	let value = await result.json().catch(() => ({}));
	if (!result.ok) throw new ApiError(value.error ?? "plan-state-unavailable", result.status);
	return value.planState;
}

/** Draft or Ready, as a pull request shows it. */
export function PlanStateBadge({ state, size = "md" }: { state: PlanState; size?: "md" | "sm" }) {
	return state === "ready"
		? <Badge icon={PullRequestOpenIcon} label="Ready" size={size} tone="success" />
		: <Badge icon={PullRequestDraftIcon} label="Draft" size={size} tone="neutral" />;
}

/**
 * The plan's state beside Build plan in the document header: its badge, which names why, and while
 * it is a draft a member's Mark ready.
 */
export function PlanStateHeader(
	{ look, onAction }: { look: PlanStateLook; onAction?: (state: PlanState) => void },
) {
	let ready = look.action?.state === "ready" ? look.action : undefined;
	let why = look.reason || look.byline;
	return (
		<span className="plan-state-header">
			<span
				aria-label={`Plan: ${look.label}. ${why}`}
				data-tooltip={why}
				data-tooltip-verbatim=""
				role="img"
			>
				<PlanStateBadge size="sm" state={look.state} />
			</span>
			{ready && onAction && (
				<button
					className="btn btn-sm btn-outline shrink-0"
					onClick={() => onAction(ready.state)}
					type="button"
				>
					{ready.label}
				</button>
			)}
		</span>
	);
}

/**
 * The plan's state at the top of Build: Draft or Ready, why, who set it at which revision, and the
 * member's action, Mark ready or Convert to draft. An action that can't be pressed now is greyed
 * out but stays focusable, its reason in the tooltip and its description; touch has no tooltip,
 * so a press hands the reason to `onExplain`.
 */
export function PlanStateCard(
	{ look, onAction, onExplain }: {
		look: PlanStateLook;
		onAction?: (state: PlanState) => void;
		onExplain?: (reason: string) => void;
	},
) {
	let reason = useId();
	let action = look.action;
	let disabled = action?.disabled;
	return (
		<section aria-label="Plan state" className="build-card plan-state" data-state={look.state}>
			<div className="plan-state-top">
				<PlanStateBadge state={look.state} />
				{action && onAction && (
					<button
						aria-describedby={disabled ? reason : undefined}
						aria-disabled={disabled ? true : undefined}
						className={`btn btn-sm ${
							action.state === "ready" ? "btn-outline" : "btn-ghost"
						} plan-state-action`}
						data-press={disabled ? "none" : undefined}
						data-tooltip={disabled}
						data-tooltip-detail={disabled ? "" : undefined}
						data-tooltip-verbatim={disabled ? "" : undefined}
						onClick={() => {
							if (disabled) onExplain?.(disabled);
							else onAction(action.state);
						}}
						type="button"
					>
						{action.label}
					</button>
				)}
				{action && onAction && disabled && <span className="sr-only" id={reason}>{disabled}</span>}
			</div>
			{look.reason && <p className="plan-state-reason">{look.reason}</p>}
			{look.held && <p className="plan-state-held">{look.held}</p>}
			{look.checking && (
				<p className="plan-state-checking" role="status">
					<LoaderIcon aria-hidden="true" className="build-card-spin" />
					Checking the changes
				</p>
			)}
			<p className="plan-state-by">{look.byline}</p>
		</section>
	);
}

/** What the confirm dialog shows, apart from the dialog itself, so a plate can show it inline. */
export function PlanStatePromptBody(
	{ busy, cancelRef, error, onCancel, onConfirm, prompt }: {
		busy?: boolean;
		cancelRef?: RefObject<HTMLButtonElement | null>;
		error?: string;
		onCancel: () => void;
		onConfirm: () => void;
		prompt: ReturnType<typeof planStatePrompt>;
	},
) {
	return (
		<>
			<p className="mt-2 text-sm text-text-secondary [overflow-wrap:anywhere]">{prompt.body}</p>
			{error && <TerminalAlert className="mt-3 text-sm text-destructive-ink">{error}
			</TerminalAlert>}
			<div className="mt-4 flex justify-end gap-2">
				<button
					className="btn btn-md btn-secondary"
					disabled={busy}
					onClick={onCancel}
					ref={cancelRef}
					type="button"
				>
					Cancel
				</button>
				<button
					aria-busy={busy || undefined}
					className="btn btn-md btn-primary"
					disabled={busy}
					onClick={onConfirm}
					type="button"
				>
					{prompt.confirm}
				</button>
			</div>
		</>
	);
}

/** Asks before a member marks the plan ready or converts it to a draft, then does it. */
export function PlanStateDialog(
	{ motion, onDismiss, onDone, revision, room, to, view }: {
		motion: NavigationDialogMotion;
		onDismiss: () => void;
		onDone: () => void;
		/** The document revision the member sees, which their mark is for. */
		revision: number;
		room: string;
		to: PlanState;
		view: PlanStateView;
	},
) {
	let cancel = useRef<HTMLButtonElement>(null);
	// This press's key: Mark ready again after an error retries the same press.
	let [key] = useState(() => crypto.randomUUID());
	let [busy, setBusy] = useState(false);
	let [error, setError] = useState<string>();
	let prompt = planStatePrompt(view, to, revision);
	let dismiss = () => {
		if (!busy) onDismiss();
	};
	let confirm = async () => {
		if (busy) return;
		setBusy(true);
		setError(undefined);
		try {
			await setPlanState(room, to, revision, key);
			onDone();
		} catch (reason) {
			setError(planStateRefusal(reason instanceof ApiError ? reason.message : undefined));
			setBusy(false);
		}
	};
	return (
		<NavigationDialog
			initialFocus={cancel}
			motion={motion}
			onDismiss={dismiss}
			title={prompt.title}
		>
			<PlanStatePromptBody
				busy={busy}
				cancelRef={cancel}
				error={error}
				onCancel={dismiss}
				onConfirm={() => void confirm()}
				prompt={prompt}
			/>
		</NavigationDialog>
	);
}

/**
 * The one confirm dialog behind every Mark ready and Convert to draft on the page: `request` opens
 * it for a state, and `dialog` is what to render, for the plan at the snapshot's revision.
 */
export function usePlanStateChange(
	room: string,
	snapshot: ImplementationSnapshot | undefined,
	reload: () => void,
): { request: (state: PlanState) => void; dialog: ReactNode } {
	let [changing, setChanging] = useState<PlanState>();
	let presence = useTransitionPresence(changing, 150, motionImmediately());
	let view = snapshot?.planState;
	let dialog = presence.phase !== "closed" && view && snapshot
		? (
			<PlanStateDialog
				motion={presence}
				onDismiss={() => setChanging(undefined)}
				onDone={() => {
					setChanging(undefined);
					reload();
				}}
				revision={snapshot.planRevision}
				room={room}
				to={presence.value}
				view={view}
			/>
		)
		: null;
	return { request: setChanging, dialog };
}
