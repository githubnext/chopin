import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { CheckIcon, MachineIcon, RestartIcon } from "@chopin/icons";
import { InlineNotice } from "@chopin/visuals/inline-notice";
import { machines as liveMachines, useLiveMachines } from "../machine-summary";
import { experimentRequest } from "./api";
import { listProblem, pairingProblem } from "./pairing-problems";
import { RunnerPool } from "./runner-pool";

import type { ReactNode } from "react";

import "./machines.css";

type Pairing = {
	input: { repository?: string; label: string };
	/** The GitHub login of the person signed in here, who approves the pairing. */
	owner: string;
	code: string;
	/** Add goes by way of GitHub, which authorizes the machine on its own. */
	authorize?: boolean;
	/** Where to go once this pairing has its machine, after GitHub authorized it. */
	connected?: string;
};

/** Where the Machines page's Learn more goes: how the pool runs every document's work. */
const POOL_GUIDE = "https://github.com/githubnext/chopin/blob/main/docs/chopin-cli.md#the-pool";

/**
 * The frame every /machines view shares inside the navigation: the page title and a line under
 * it, on the ground, scrolling on its own.
 */
function MachinesFrame(
	{ children, description, title }: {
		children: ReactNode;
		description?: ReactNode;
		title: string;
	},
) {
	let heading = useRef<HTMLHeadingElement>(null);
	useLayoutEffect(() => {
		if (!document.activeElement?.closest('[role="dialog"]')) {
			heading.current?.focus({ preventScroll: true });
		}
	}, [title]);
	return (
		<div className="machines-page" data-hosted="">
			<main className="machines-main">
				<div className="machines-heading">
					<div className="machines-title">
						<div className="min-w-0">
							<h1 className="text-xl font-semibold" ref={heading} tabIndex={-1}>{title}</h1>
							{description && (
								<p className="machines-description mt-1 text-sm text-text-secondary">
									{description}
								</p>
							)}
						</div>
					</div>
				</div>
				{children}
			</main>
		</div>
	);
}

/**
 * /machines: the server's pool, which everyone reads and an operator sizes, asked for again every
 * few seconds while the page is in view. On a server with no pool, who can add machines to one.
 */
function MachinesPage() {
	let { machines, pool, error } = useLiveMachines(true);
	let retry = useCallback(() => void liveMachines.load(), []);
	let problem = error ? listProblem(error) : undefined;
	let loaded = !!machines || !!pool;
	return (
		<MachinesFrame
			description={
				<>
					Your documents plan and build on shared Linux and Windows machines that Chopin starts for
					you. Operators set their size.{" "}
					<a className="machines-link" href={POOL_GUIDE} rel="noreferrer" target="_blank">
						Learn more
					</a>
				</>
			}
			title="Machines"
		>
			{problem && (
				<InlineNotice
					actions={problem.retry && (
						<button className="btn btn-xs btn-outline" onClick={retry} type="button">
							<RestartIcon aria-hidden="true" />
							Retry
						</button>
					)}
					message={problem.body}
					title={problem.title}
				/>
			)}
			{pool
				? <RunnerPool onSaved={retry} pool={pool} />
				: loaded && !error && (
					<p className="m-0 text-sm text-text-secondary">
						This Chopin server has no pool yet. Ask whoever runs it to add machines to its pool.
					</p>
				)}
			{!loaded && !error && <p className="sr-only" role="status">Loading the pool…</p>}
		</MachinesFrame>
	);
}

/** The pairing card's shape while the pairing is on its way. */
function PairingLoading() {
	return (
		<>
			<div aria-hidden="true" className="machines-card machines-skeleton-card">
				<span className="machines-skeleton-bar" data-width="name" />
				<span className="machines-skeleton-bar" data-width="code" />
				<span className="machines-skeleton-bar" data-width="detail" />
				<span className="machines-skeleton-bar" data-width="button" />
			</div>
			<p className="sr-only" role="status">Loading this pairing…</p>
		</>
	);
}

export default function PairingPage() {
	let id = new URLSearchParams(location.search).get("pairing");
	let [pairing, setPairing] = useState<Pairing>();
	let [loadError, setLoadError] = useState("");
	let [approveError, setApproveError] = useState("");
	let [attempt, setAttempt] = useState(0);
	let [busy, setBusy] = useState(false);
	let [url, setUrl] = useState("");
	// Off by default: without it, Chopin starts nothing on this machine by itself (rebuilds and
	// prototypes); what people press Build or Run for reaches it from the line.
	let [autoRun, setAutoRun] = useState(false);
	let helpId = useId();
	useEffect(() => {
		let abort = new AbortController();
		// Without a pairing, /machines shows the pool.
		if (!id) return;
		setLoadError("");
		experimentRequest<Pairing>(
			`/api/connector/pairings/${encodeURIComponent(id)}`,
			undefined,
			abort.signal,
		)
			.then(value => {
				setPairing(value);
				if (value.connected) setUrl(value.connected);
			}).catch(error => {
				if (!abort.signal.aborted) setLoadError(String(error?.message || "unavailable"));
			});
		return () => abort.abort();
	}, [id, attempt]);
	async function connect() {
		setBusy(true);
		setApproveError("");
		try {
			let result = await experimentRequest<{ url?: string; authorize?: string }>(
				`/api/connector/pairings/${encodeURIComponent(id!)}/approve`,
				{ autoRun },
			);
			// GitHub authorizes the machine on its own, then returns to this page.
			if (result.authorize) {
				location.assign(result.authorize);
				return;
			}
			setUrl(result.url ?? "/");
		} catch (error) {
			setApproveError(error instanceof Error && error.message ? error.message : "unavailable");
		} finally {
			setBusy(false);
		}
	}
	if (!id) return <MachinesPage />;
	let repository = pairing?.input.repository;
	let label = pairing?.input.label;
	let problem = loadError
		? pairingProblem(loadError, "load", repository)
		: approveError
		? pairingProblem(approveError, "approve", repository)
		: undefined;
	// A link that no longer works gives way to its notice; a failed Add can be pressed again.
	let ended = !!loadError || !!problem && !problem.retry;
	return (
		<MachinesFrame
			description={url
				? `${label} is ready for ${repository ?? "your documents"}.`
				: ended
				? "Chopin plans and builds on the machines you add."
				: repository
				? `Add this checkout of ${repository} so Chopin can plan and build in any of its documents.`
				: pairing
				? `Add ${label} so Chopin can plan and build on it.`
				: "Chopin plans and builds on the machines you add."}
			title={url ? "Machine added" : ended ? "Add a machine" : "Add this machine?"}
		>
			{problem && (
				<InlineNotice
					actions={(ended || loadError) && (
						<>
							{problem.retry && loadError && (
								<button
									className="btn btn-xs btn-outline"
									onClick={() => setAttempt(value => value + 1)}
									type="button"
								>
									<RestartIcon aria-hidden="true" />
									Try again
								</button>
							)}
							<a className="btn btn-xs btn-outline" href="/machines">Go to Machines</a>
						</>
					)}
					message={problem.body}
					title={problem.title}
				/>
			)}
			{!pairing && !loadError && <PairingLoading />}
			{pairing && !ended && (
				<div className="machines-card">
					<div className="machines-pairing-label">
						<MachineIcon aria-hidden="true" className="machines-entry-icon" size={18} />
						<span className="machines-name font-medium">{label}</span>
						{repository && <span className="text-text-secondary">{repository}</span>}
						{!url && (
							<span className="machines-approver">
								Approving as <span className="font-medium text-text-primary">@{pairing.owner}</span>
							</span>
						)}
					</div>
					{url
						? (
							<>
								<p className="machines-paired" role="status">
									<CheckIcon aria-hidden="true" className="machines-handshake-check" size={16} />
									Connected
								</p>
								<a className="btn btn-md btn-primary self-start" href={url}>
									{repository ? `Open ${repository}` : "Open Chopin"}
								</a>
							</>
						)
						: (
							<>
								<div className="machines-code-check">
									<p className="m-0 text-text-secondary">
										Check that your terminal shows this code
									</p>
									<code className="machines-code">{pairing.code}</code>
								</div>
								<div className="machines-auto">
									<label className="machines-auto-label">
										<input
											aria-describedby={helpId}
											checked={autoRun}
											className="choice-control size-4 shrink-0"
											disabled={busy}
											onChange={event => setAutoRun(event.target.checked)}
											type="checkbox"
										/>
										<span>Let Chopin build and prototype automatically on this machine</span>
									</label>
									<p className="machines-detail machines-auto-help" id={helpId}>
										Off: Chopin starts nothing here by itself. On: Chopin can also rebuild what you
										built when its document changes, and prototype passages you write.
									</p>
								</div>
								<div className="machines-pairing-actions">
									<button
										className="btn btn-md btn-primary"
										disabled={busy}
										onClick={() => void connect()}
										type="button"
									>
										Add machine
									</button>
									{/* Nothing to cancel on the server: an unapproved pairing expires on its own. */}
									<a className="btn btn-md btn-ghost" href="/machines">Not my machine</a>
									{pairing.authorize && (
										<p className="machines-authorize-note">
											GitHub may ask you to authorize this machine.
										</p>
									)}
								</div>
							</>
						)}
				</div>
			)}
		</MachinesFrame>
	);
}
