import { LinkIcon, RestartIcon, WarningIcon } from "@chopin/icons";
import { Badge, EmptyState } from "@chopin/visuals";
import { InlineNotice } from "@chopin/visuals/inline-notice";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import { useDialog } from "../ai-accounts/dialogs";
import { NavigationDialog } from "../navigation-dialog";
import { TerminalAlert } from "../terminal-alert";
import {
	acknowledgeApps,
	approvedLine,
	ConnectedAppsError,
	disconnectApp,
	listConnectedApps,
	scopeLines,
	unseen,
	usedLine,
} from "./apps";
import { useRecheck } from "./recheck";

import type { ConnectedApp } from "@chopin/protocol/connected-apps";
import type { NavigationDialogMotion } from "../navigation-dialog";

import "./connected-apps.css";

function failure(error: unknown): string {
	return error instanceof ConnectedAppsError
		? error.message
		: "Something went wrong. Try again in a moment.";
}

/**
 * The person's connected apps. Those the new-app notice was about are marked New while the page
 * is open, and seeing them here acknowledges them, so no browser of the person's shows the notice
 * again.
 */
function useConnectedApps() {
	let [apps, setApps] = useState<ConnectedApp[]>();
	let [fresh, setFresh] = useState<ReadonlySet<string>>(new Set());
	let [shown, setShown] = useState<readonly string[]>([]);
	let [problem, setProblem] = useState<string>();
	let request = useRef<AbortController>(undefined);
	let asked = useRef(0);
	let load = useCallback(async () => {
		asked.current = Date.now();
		request.current?.abort();
		let controller = new AbortController();
		request.current = controller;
		setProblem(undefined);
		try {
			let listed = await listConnectedApps(controller.signal);
			if (controller.signal.aborted) return;
			let seen = unseen(listed).map(app => app.id);
			setApps(listed);
			setFresh(current => new Set([...current, ...seen]));
			setShown(seen);
		} catch (error) {
			if (controller.signal.aborted) return;
			setProblem(failure(error));
		}
	}, []);
	let check = useCallback(() => void load(), [load]);
	useRecheck(check, asked, true);
	useEffect(() => () => request.current?.abort(), []);
	// Acknowledged once their rows are on the page, never by a page left before it drew them.
	useEffect(() => {
		if (shown.length > 0) void acknowledgeApps(shown).catch(() => {});
	}, [shown]);
	return { apps, setApps, fresh, problem, load };
}

function ConnectedAppRow(
	{ app, fresh, now, onDisconnect }: {
		app: ConnectedApp;
		fresh: boolean;
		now: Date;
		onDisconnect: (app: ConnectedApp) => void;
	},
) {
	return (
		<li className="connected-app" data-app={app.id}>
			<div className="connected-app-text">
				<h3 className="connected-app-name">
					<span className="connected-app-title">{app.name}</span>
					{fresh && <Badge icon={WarningIcon} label="New" size="sm" tone="warning" />}
				</h3>
				{scopeLines(app.scopes).map(line => <p className="connected-app-line" key={line}>{line}
				</p>)}
				<p className="connected-app-line connected-app-meta">{approvedLine(app, now)}</p>
				<p className="connected-app-line connected-app-meta">{usedLine(app, now)}</p>
			</div>
			<div className="connected-app-action">
				<button
					aria-label={`Disconnect ${app.name}`}
					className="btn btn-sm btn-outline"
					onClick={() => onDisconnect(app)}
					type="button"
				>
					Disconnect
				</button>
			</div>
		</li>
	);
}

function DisconnectDialog(
	{ app, motion, onDismiss, onDisconnected }: {
		app: ConnectedApp;
		motion: NavigationDialogMotion;
		onDismiss: () => void;
		onDisconnected: () => void;
	},
) {
	let cancel = useRef<HTMLButtonElement>(null);
	let [busy, setBusy] = useState(false);
	let [error, setError] = useState<string>();
	let dismiss = () => {
		if (!busy) onDismiss();
	};
	async function disconnect() {
		if (busy) return;
		setBusy(true);
		setError(undefined);
		try {
			await disconnectApp(app.id);
			onDisconnected();
		} catch (err) {
			setError(failure(err));
			setBusy(false);
		}
	}
	return (
		<NavigationDialog
			className="connected-apps-dialog"
			initialFocus={cancel}
			motion={motion}
			onDismiss={dismiss}
			title={`Disconnect ${app.name}?`}
		>
			<p className="connected-apps-dialog-lead">
				{app.name}{" "}
				stops working with Chopin at once. To use it again, connect it again from the app.
			</p>
			{error && <TerminalAlert className="mt-3 text-sm text-destructive-ink">{error}
			</TerminalAlert>}
			<div className="connected-apps-dialog-actions">
				<button
					className="btn btn-md btn-secondary"
					disabled={busy}
					onClick={dismiss}
					ref={cancel}
					type="button"
				>
					Cancel
				</button>
				<button
					className="btn btn-md btn-destructive"
					disabled={busy}
					onClick={() => void disconnect()}
					type="button"
				>
					{busy ? "Disconnecting…" : "Disconnect"}
				</button>
			</div>
		</NavigationDialog>
	);
}

export default function ConnectedAppsPage() {
	let heading = useRef<HTMLHeadingElement>(null);
	let main = useRef<HTMLElement>(null);
	let listHeading = useId();
	let { apps, setApps, fresh, problem, load } = useConnectedApps();
	let [disconnecting, setDisconnecting] = useState<ConnectedApp>();
	let [returnTo, setReturnTo] = useState<string>();
	let [announcement, setAnnouncement] = useState("");
	let dialog = useDialog(disconnecting);
	let now = new Date();
	useLayoutEffect(() => {
		if (!document.activeElement?.closest('[role="dialog"]')) {
			heading.current?.focus({ preventScroll: true });
		}
	}, []);
	let dialogShown = dialog.phase === "opening" || dialog.phase === "open";
	useLayoutEffect(() => {
		if (!returnTo || dialogShown) return;
		setReturnTo(undefined);
		let active = document.activeElement;
		if (active && active !== document.body && !active.closest("[inert]")) return;
		let row = main.current?.querySelector(`[data-app="${returnTo}"]`);
		let next = row?.querySelector<HTMLElement>("button:enabled")
			?? main.current?.querySelector<HTMLElement>(".connected-app button:enabled")
			?? heading.current;
		next?.focus();
	}, [returnTo, dialogShown]);
	return (
		<div className="connected-apps-page" data-hosted="">
			<main className="connected-apps-main" ref={main}>
				<div className="connected-apps-heading">
					<h1 className="text-xl font-semibold" ref={heading} tabIndex={-1}>Connected apps</h1>
					<p className="connected-apps-description text-sm text-text-secondary">
						These apps can use Chopin as you through its MCP server. Each app chose its own name, so
						check when and where you approved it, and disconnect one you don't recognize or no
						longer use.
					</p>
				</div>
				<p className="sr-only" role="status">{announcement}</p>
				{apps
					? apps.length > 0
						? (
							<section aria-labelledby={listHeading} className="connected-apps-section">
								<h2 className="connected-apps-section-title" id={listHeading}>
									Apps that can use Chopin as you
								</h2>
								<ul className="connected-apps-list">
									{apps.map(app => (
										<ConnectedAppRow
											app={app}
											fresh={fresh.has(app.id)}
											key={app.id}
											now={now}
											onDisconnect={setDisconnecting}
										/>
									))}
								</ul>
							</section>
						)
						: (
							<EmptyState
								appearance="framed"
								description="An app appears here after you add Chopin's MCP server to it and approve it in Chopin."
								icon={LinkIcon}
								title="No connected apps"
							/>
						)
					: problem
					? (
						<InlineNotice
							actions={
								<button
									className="btn btn-xs btn-outline"
									onClick={() => void load()}
									type="button"
								>
									<RestartIcon aria-hidden="true" />
									Retry
								</button>
							}
							message={problem}
							title="Couldn't load your connected apps"
						/>
					)
					: <p className="connected-apps-loading" role="status">Loading your connected apps…</p>}
			</main>
			{dialog.phase !== "closed" && (
				<DisconnectDialog
					app={dialog.value}
					key={dialog.value.id}
					motion={dialog}
					onDismiss={() => {
						setReturnTo(dialog.value.id);
						setDisconnecting(undefined);
					}}
					onDisconnected={() => {
						let { id, name } = dialog.value;
						setApps(current => current?.filter(app => app.id !== id));
						setDisconnecting(undefined);
						setReturnTo(id);
						setAnnouncement(`${name} disconnected`);
					}}
				/>
			)}
		</div>
	);
}
