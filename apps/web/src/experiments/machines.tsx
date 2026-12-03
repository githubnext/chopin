import { useCallback, useEffect, useRef, useState } from "react";
import { RestartIcon } from "@chopin/icons";
import { InlineNotice } from "@chopin/visuals/inline-notice";
import { setFavorite, setShared } from "../machine-choice";
import { allMachines, machines as liveMachines, useLiveMachines } from "../machine-summary";
import { NavigationDialog } from "../navigation-dialog";
import { TerminalAlert } from "../terminal-alert";
import { session } from "../api";
import { experimentRequest, ExperimentRequestError } from "./api";
import { listProblem } from "./pairing-problems";

import type { Machine } from "../machine-summary";
import type { NavigationDialogMotion } from "../navigation-dialog";

/**
 * The signed-in person's machines, and the teammates' machines shared with them, asked for again
 * every few seconds while the page is in view. `machines` is undefined until the first answer;
 * `error` is the server's code for the last failed answer, which the page turns into words. The
 * sidebar's count shares the same list.
 */
export function useMachines() {
	let { machines, teammates, pool, error } = useLiveMachines(true);
	let [recommended, setRecommended] = useState<string | null>(null);
	useEffect(() => {
		let abort = new AbortController();
		fetch("/api/connector/version", { signal: abort.signal })
			.then(response => response.ok ? response.json() : undefined)
			.then(value => setRecommended(value?.version ?? null), () => {});
		return () => abort.abort();
	}, []);
	let forget = (id: string) => liveMachines.update(list => list.filter(value => value.id !== id));
	let retry = useCallback(() => void liveMachines.load(), []);
	/** Set or clear the favorite: starred at once, then as the server says. */
	let favor = async (id: string, favorite: boolean) => {
		let before = allMachines({ machines, teammates })?.find(value => value.favorite)?.id ?? null;
		liveMachines.favor(favorite ? id : before === id ? null : before);
		try {
			liveMachines.favor(await setFavorite(id, favorite));
		} catch {
			void liveMachines.load();
		}
	};
	/** Share a machine with teammates or stop: switched at once, then as the server says. */
	let share = async (id: string, shared: boolean) => {
		let mark = (value: boolean) =>
			liveMachines.update(list =>
				list.map(item => item.id === id ? { ...item, shared: value } : item)
			);
		mark(shared);
		try {
			mark(await setShared(id, shared));
		} catch {
			void liveMachines.load();
		}
	};
	return { machines, teammates, pool, error, recommended, forget, retry, favor, share };
}

/**
 * The latest machine to turn up while the page was open, so it can be announced. The first answer
 * only sets what was already there.
 */
export function useArrivedMachine(list: Machine[] | undefined) {
	let [arrived, setArrived] = useState<Machine>();
	let known = useRef<Set<string>>(undefined);
	useEffect(() => {
		if (!list) return;
		let previous = known.current;
		known.current = new Set(list.map(machine => machine.id));
		let fresh = previous && list.find(machine => !previous.has(machine.id));
		if (fresh) setArrived(fresh);
	}, [list]);
	return arrived;
}

/** A failed load of the machine list, in words, with a way to ask again now. */
export function MachinesProblem({ code, onRetry }: { code: string; onRetry: () => void }) {
	let problem = listProblem(code);
	return (
		<InlineNotice
			actions={problem.retry && (
				<button className="btn btn-xs btn-outline" onClick={onRetry} type="button">
					<RestartIcon aria-hidden="true" />
					Retry
				</button>
			)}
			message={problem.body}
			title={problem.title}
		/>
	);
}

/**
 * The signed-in person, who owns every machine the page lists: their GitHub login and avatar,
 * asked for here so the first page load needn't carry them.
 */
export function useOwner() {
	let [owner, setOwner] = useState<Owner>();
	useEffect(() => {
		let current = true;
		session().then(value => {
			if (current && value.user) {
				setOwner({ login: value.user.login, avatarUrl: value.user.avatarUrl || undefined });
			}
		}, () => {});
		return () => {
			current = false;
		};
	}, []);
	return owner;
}

/** A machine's owner, as the Machines page shows them. */
export type Owner = { login: string; avatarUrl?: string | undefined };

/** The signed-in person's GitHub login. */
export function useLogin() {
	return useOwner()?.login;
}

/** Move within /machines as the navigation shell does for a link, so it renders the new view. */
export function goTo(path: string) {
	history.pushState(null, "", path);
	window.dispatchEvent(new PopStateEvent("popstate"));
}

/** Where the machine list will be, while its first answer is on the way. */
export function MachinesLoading() {
	return (
		<section aria-busy="true" aria-label="Your machines" className="machines-section">
			<h2 className="text-base font-semibold">Your machines</h2>
			<div aria-hidden="true" className="machines-skeleton">
				<span className="machines-skeleton-head" />
				<span className="machines-skeleton-row">
					<span className="machines-skeleton-stack">
						<span className="machines-skeleton-bar" data-width="name" />
						<span className="machines-skeleton-bar" data-width="detail" />
					</span>
					<span className="machines-skeleton-bar" data-width="status" />
				</span>
			</div>
			<p className="sr-only" role="status">Loading your machines…</p>
		</section>
	);
}

/** Asks before disconnecting a machine for good, which also stops the connector running on it. */
export function DisconnectMachineDialog(
	{ machine, motion, onDisconnected, onDismiss }: {
		machine: Machine;
		motion: NavigationDialogMotion;
		onDisconnected: () => void;
		onDismiss: () => void;
	},
) {
	let cancel = useRef<HTMLButtonElement>(null);
	let [busy, setBusy] = useState(false);
	let [failed, setFailed] = useState<false | { said?: string }>(false);
	let dismiss = () => {
		if (!busy) onDismiss();
	};
	async function disconnect() {
		if (busy) return;
		setBusy(true);
		setFailed(false);
		try {
			await experimentRequest(
				`/api/connector/machines/${encodeURIComponent(machine.id)}/revoke`,
				{},
			);
			onDisconnected();
		} catch (error) {
			setFailed(
				error instanceof ExperimentRequestError && error.code === "machine-store-unavailable"
					? { said: error.message }
					: {},
			);
			setBusy(false);
		}
	}
	return (
		<NavigationDialog
			initialFocus={cancel}
			motion={motion}
			onDismiss={dismiss}
			title={`Disconnect ${machine.label}?`}
		>
			<p className="machines-dialog-copy mt-2 text-sm text-text-secondary">
				The connector on{" "}
				<strong className="font-semibold text-text-primary">{machine.label}</strong>{" "}
				stops, and the machine is no longer paired with Chopin. To use it again, run{" "}
				<code className="font-mono text-text-primary">chopin connect</code> on it.
			</p>
			{failed && (
				<TerminalAlert className="mt-3 text-sm text-destructive-ink">
					{failed.said
						?? `Couldn't disconnect ${machine.label}. Check your connection, then try again.`}
				</TerminalAlert>
			)}
			<div className="mt-4 flex justify-end gap-2">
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
					{busy ? "Disconnecting..." : "Disconnect machine"}
				</button>
			</div>
		</NavigationDialog>
	);
}
