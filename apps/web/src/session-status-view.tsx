/**
 * Where a session runs, drawn the same way everywhere a person meets it: as the strip on Chat's
 * composer, and as a line in a build's run card or an investigation's card. A glyph, the one fact,
 * what comes next or what to do under it, and at most one action: Retry, which asks for the session
 * again without a message, or the runners, where an operator adds machines. It is no live region of
 * its own: the page's one polite live region speaks the same words (`spokenPlanner`).
 */

import {
	ArrowRightIcon,
	ClockIcon,
	RedoIcon,
	RestartIcon,
	ServerIcon,
	WarningIcon,
} from "@chopin/icons";

import { navigateTo } from "./chat/navigate";
import { ConnectingIndicator } from "./connecting-indicator";

import type { MouseEvent } from "react";
import type { SessionGlyph, SessionStatus } from "./session-status";

import "./session-status-view.css";

/** The Runners page, where an operator adds machines. */
export const RUNNERS_PATH = "/runners";

function Glyph({ glyph }: { glyph: SessionGlyph }) {
	switch (glyph) {
		case "clock":
			return <ClockIcon size={16} />;
		case "connecting":
			return <ConnectingIndicator />;
		case "server":
			return <ServerIcon size={16} />;
		case "moved":
			return <ArrowRightIcon size={16} />;
		case "resumed":
			return <RestartIcon size={16} />;
		case "warning":
			return <WarningIcon size={16} />;
	}
}

/** Follows the runners link inside the app, leaving a modified or middle click to the browser. */
function openRunners(event: MouseEvent<HTMLAnchorElement>) {
	if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
		return;
	}
	event.preventDefault();
	navigateTo(RUNNERS_PATH);
}

export function SessionStatusView(
	{ status, density, onRetry, retryDisabled, id }: {
		status: SessionStatus;
		/** A strip on the composer, or a line in a card. */
		density: "strip" | "line";
		/** Asks for the session again; without it, a session that couldn't start offers no Retry. */
		onRetry?: () => void;
		retryDisabled?: boolean;
		/** What a field's `aria-describedby` points at. */
		id?: string;
	},
) {
	return (
		<div
			className="session-status"
			data-density={density}
			data-passing={status.passing || undefined}
			data-session-status=""
			data-tone={status.tone}
			id={id}
		>
			<span aria-hidden="true" className="session-status-glyph">
				<Glyph glyph={status.glyph} />
			</span>
			<span className="session-status-words">
				<span className="session-status-text">{status.text}</span>
				<span className="session-status-next">{status.next}</span>
			</span>
			{status.action === "retry" && onRetry && (
				<button
					className="btn btn-xs btn-outline-danger session-status-action"
					disabled={retryDisabled}
					onClick={onRetry}
					type="button"
				>
					<RedoIcon aria-hidden="true" />
					Retry
				</button>
			)}
			{status.action === "runners" && (
				<a
					className="btn btn-xs btn-ghost session-status-action"
					href={RUNNERS_PATH}
					onClick={openRunners}
				>
					Open runners
				</a>
			)}
		</div>
	);
}
