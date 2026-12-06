import { useRef, useState } from "react";

import * as Api from "./api";
import { NavigationDialog } from "./navigation-dialog";
import { TerminalAlert } from "./terminal-alert";

import type { NavigationDialogMotion } from "./navigation-dialog";

/** Signs out everywhere (`NavigationShell`); on success the page leaves, so it settles only on failure. */
export type SignOutEverywhere = (options: {
	/** An earlier try may have reached Chopin, so a sign-in found ended may be that try's doing. */
	retried: boolean;
	onWait: (milliseconds: number) => void;
}) => Promise<void>;

/**
 * What went wrong, in words, and whether the try may have reached Chopin and signed out anyway.
 * `earlier` is a try before this one that may have reached Chopin (a wait while it restarted, a
 * failure that got no answer): what this try's answer says is only of this try.
 */
export function everywhereFailure(
	reason: unknown,
	{ earlier = false, login }: { earlier?: boolean; login: string },
): { message: string; reached: boolean } {
	if (!(reason instanceof Api.ApiError)) {
		return {
			message:
				"Couldn't reach Chopin, so you may not be signed out everywhere. Check your connection, then try again.",
			reached: true,
		};
	}
	if (reason.status === 401) {
		return {
			message:
				"Your sign-in in this browser has already ended, so Chopin can't tell whose sign-ins to end. Sign in again, then choose Sign out everywhere.",
			reached: false,
		};
	}
	if (reason.status === 409) {
		return {
			message: earlier
				? `This browser is signed in to another account now, so this try signed nobody out. An earlier try may already have signed @${login} out everywhere: to be sure, sign in as @${login}, then choose Sign out everywhere again.`
				: "This browser is signed in to another account now, so Chopin didn't sign anyone out. Reload the page to see which account it is.",
			reached: false,
		};
	}
	if (reason.status === 403) {
		return {
			message:
				"Chopin refused this because it didn't come from Chopin's own page. Reload the page, then try again.",
			reached: false,
		};
	}
	if (reason.status === 503) {
		return {
			message:
				"Chopin was restarting for too long to finish signing you out everywhere. Try again in a minute.",
			reached: true,
		};
	}
	if (reason.status === 502 || reason.status === 504) {
		return {
			message:
				"Chopin stopped before it answered, so you may already be signed out everywhere. Try again to be sure.",
			reached: true,
		};
	}
	return {
		message: `Chopin couldn't sign you out everywhere (error ${reason.status}). Try again.`,
		reached: true,
	};
}

/** How long until the next try, as the dialog says it. */
export function waitLine(milliseconds: number): string {
	let seconds = Math.max(1, Math.ceil(milliseconds / 1_000));
	return `Chopin is restarting. Trying again in ${seconds} ${
		seconds === 1 ? "second" : "seconds"
	}…`;
}

/**
 * Asks before ending every sign-in of the person, saying what ends with it. Cancel, Escape or
 * the backdrop back out while nothing runs; the red button signs out everywhere, says each wait
 * while Chopin restarts, and lands on the sign-in page once a server signed out.
 */
export function SignOutEverywhereDialog(
	{
		login,
		motion,
		onDismiss,
		signOut,
	}: {
		login: string;
		motion: NavigationDialogMotion;
		onDismiss: () => void;
		signOut: SignOutEverywhere;
	},
) {
	let cancel = useRef<HTMLButtonElement>(null);
	let reached = useRef(false);
	let [running, setRunning] = useState(false);
	let [waiting, setWaiting] = useState<number>();
	let [error, setError] = useState<{ message: string; next?: "sign-in" | "reload" }>();
	let dismiss = () => {
		if (!running) onDismiss();
	};
	let run = async () => {
		if (running) return;
		setRunning(true);
		setError(undefined);
		setWaiting(undefined);
		// A wait means a server answered 503, which may have come after it wrote (`Api.logout`).
		let waited = false;
		try {
			await signOut({
				retried: reached.current,
				onWait: milliseconds => {
					waited = true;
					setWaiting(milliseconds);
				},
			});
		} catch (reason) {
			let failure = everywhereFailure(reason, { earlier: reached.current || waited, login });
			reached.current ||= failure.reached;
			let status = reason instanceof Api.ApiError ? reason.status : undefined;
			setError({
				message: failure.message,
				...status === 401 ? { next: "sign-in" as const } : {},
				...status === 409 ? { next: "reload" as const } : {},
			});
			setWaiting(undefined);
			setRunning(false);
		}
	};

	return (
		<NavigationDialog
			initialFocus={cancel}
			motion={motion}
			onDismiss={dismiss}
			title="Sign out everywhere?"
		>
			<p className="mt-2 text-sm text-text-secondary [overflow-wrap:anywhere]">
				This ends every Chopin sign-in of{" "}
				<strong className="font-semibold text-text-primary">@{login}</strong>: in every browser,
				this one included, and any kept for work still running. It disconnects every app you
				approved and stops your Planners, with their running turns, and the builds, investigations
				and AI launches you started. Work you start after you sign in again runs as usual.
			</p>
			{waiting !== undefined && (
				<p className="mt-3 text-sm text-text-secondary" role="status">{waitLine(waiting)}</p>
			)}
			{error !== undefined && (
				<TerminalAlert className="mt-3 text-sm text-destructive-ink">{error.message}</TerminalAlert>
			)}
			<div className="mt-4 flex justify-end gap-2">
				<button
					className="btn btn-md btn-secondary"
					disabled={running}
					onClick={dismiss}
					ref={cancel}
					type="button"
				>
					Cancel
				</button>
				{error?.next
					? (
						<a className="btn btn-md btn-primary" href="/">
							{error.next === "sign-in" ? "Sign in again" : "Reload"}
						</a>
					)
					: (
						<button
							aria-busy={running || undefined}
							className="btn btn-md btn-destructive"
							disabled={running}
							onClick={() => void run()}
							type="button"
						>
							{running ? "Signing out…" : "Sign out everywhere"}
						</button>
					)}
			</div>
		</NavigationDialog>
	);
}
