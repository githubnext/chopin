import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { safeSessionStorage } from "@chopin/editor/browser-storage";
import { useTransitionPresence } from "@chopin/editor/transition-presence";
import { ArrowLeftIcon, CheckIcon, MachineIcon, RestartIcon } from "@chopin/icons";
import { InlineNotice } from "@chopin/visuals/inline-notice";
import { allMachines } from "../machine-summary";
import { motionImmediately } from "../motion-input";
import { AddServerPage } from "./add-server";
import { experimentRequest } from "./api";
import { AddComputerDialog, AddMachineMenu } from "./machine-setup";
import { MachineDetail, YourMachines } from "./machine-list";
import { goTo, useArrivedMachine, useMachines, useOwner } from "./machines";
import { pairingProblem } from "./pairing-problems";
import { SETUP_GUIDE } from "./setup-commands";

import type { ReactNode } from "react";
import type { MachineKind } from "./machine-setup";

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

/**
 * The frame every /machines view shares inside the navigation: the page title and its action, on
 * the ground, scrolling on its own. `lead` sits above the title, as Back does.
 */
function MachinesFrame(
	{ action, children, description, lead, title }: {
		action?: ReactNode;
		children: ReactNode;
		description?: ReactNode;
		lead?: ReactNode;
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
					{lead}
					<div className="machines-title">
						<div className="min-w-0">
							<h1 className="text-xl font-semibold" ref={heading} tabIndex={-1}>{title}</h1>
							{description && (
								<p className="machines-description mt-1 text-sm text-text-secondary">
									{description}
								</p>
							)}
						</div>
						{action}
					</div>
				</div>
				{children}
			</main>
		</div>
	);
}

/** The page for adding a server with a key, as /machines?server, so it shares /machines's route. */
const SERVER_PATH = "/machines?server";

/**
 * The person's machines, under Add machine: Local opens a dialog with the command to run,
 * Cloud goes to its own page. Neither waits for the machine: it appears in the table, which
 * asks again every few seconds. With no machine yet, the page is only the banner offering the same
 * menu.
 */
function MachinesHome({ onServer }: { onServer: () => void }) {
	let machines = useMachines();
	let list = machines.machines;
	let arrived = useArrivedMachine(list);
	let bannerId = useId();
	let owner = useOwner();
	// /machines?add, as a document's machine button's Add machine opens it, starts with the dialog.
	let [adding, setAdding] = useState(() => new URLSearchParams(location.search).has("add"));
	useEffect(() => {
		if (new URLSearchParams(location.search).has("add")) {
			history.replaceState(null, "", "/machines");
		}
	}, []);
	let dialog = useTransitionPresence(adding ? true : undefined, 150, motionImmediately());
	let [announcement, setAnnouncement] = useState("");
	let announced = useRef<string>(undefined);
	// Other machines that turn up while the page is open are announced as they arrive.
	useEffect(() => {
		if (!arrived || announced.current === arrived.id) return;
		announced.current = arrived.id;
		setAnnouncement(`${arrived.label} ${arrived.connected ? "connected" : "added"}`);
	}, [arrived]);
	let choose = (kind: MachineKind) => kind === "computer" ? setAdding(true) : onServer();
	return (
		<MachinesFrame
			action={<AddMachineMenu onChoose={choose} />}
			description={
				<>
					Your documents plan and build on these machines, with your own coding agent. Use a local
					machine you work on, or a cloud machine that stays on.{" "}
					<a className="machines-link" href={SETUP_GUIDE} rel="noreferrer" target="_blank">
						Learn more
					</a>
				</>
			}
			title="Machines"
		>
			<p className="sr-only" role="status">{announcement}</p>
			{list?.length === 0 && (
				<section aria-labelledby={bannerId} className="machines-banner">
					<h2 className="text-base font-semibold" id={bannerId}>Add your first machine</h2>
					<p className="machines-banner-copy">
						Chopin plans and builds on your machines. Add the computer you’re on, or a cloud
						machine.
					</p>
					<div>
						<AddMachineMenu onChoose={choose} />
					</div>
				</section>
			)}
			<YourMachines machines={machines} owner={owner} />
			{dialog.phase !== "closed" && (
				<AddComputerDialog
					motion={dialog}
					onDismiss={() => setAdding(false)}
				/>
			)}
		</MachinesFrame>
	);
}

/**
 * /machines, or /machines?server for adding a server, read from the address as the navigation shell
 * renders the route again on every move between them. Its links go either way; Cloud, a
 * menu item rather than a link, moves through history the way Back does, which the shell follows.
 */
function MachinesPage() {
	let search = new URLSearchParams(location.search);
	let machine = search.get("machine");
	if (machine) return <MachinePage id={machine} />;
	if (search.has("server")) {
		return (
			<MachinesFrame
				description="Choose its settings, then copy the install script to the server."
				lead={
					<a className="machines-back" href="/machines">
						<ArrowLeftIcon aria-hidden="true" size={16} />
						Machines
					</a>
				}
				title="Add a cloud machine"
			>
				<AddServerPage />
			</MachinesFrame>
		);
	}
	return (
		<MachinesHome
			onServer={() => goTo(SERVER_PATH)}
		/>
	);
}

/**
 * One machine, as its row in the list opens it. Back returns to the list where it was: through
 * history when the phone list is the page before, so its scroll is kept. Its state shows once, in
 * the Status row.
 */
function MachinePage({ id }: { id: string }) {
	let machines = useMachines();
	let owner = useOwner();
	let machine = allMachines(machines)?.find(value => value.id === id);
	return (
		<MachinesFrame
			lead={
				<button
					className="machines-back"
					onClick={() => {
						if (safeSessionStorage.getItem("chopin:machines:scroll") !== null) history.back();
						else goTo("/machines");
					}}
					type="button"
				>
					<ArrowLeftIcon aria-hidden="true" size={16} />
					Machines
				</button>
			}
			title={machine?.label ?? "Machine"}
		>
			<MachineDetail id={id} machines={machines} owner={owner} />
		</MachinesFrame>
	);
}

/** How soon, and how many times, the list is asked again while the just-paired machine connects. */
const FOLLOW_MS = 500;
const FOLLOW_TRIES = 10;

/**
 * After pairing, the person's machines, the new one among them. The machine connects a moment
 * after Add, so the list is asked again right away until it shows that, rather than a poll
 * later.
 */
function ConnectedMachines({ label }: { label: string }) {
	let machines = useMachines();
	let retry = machines.retry;
	let tries = useRef(0);
	// Newest first, so the first of that name is the one just paired.
	let machine = machines.machines?.find(value => value.label === label);
	let waiting = !!machines.machines && !machine?.connected;
	useEffect(() => {
		if (!waiting || tries.current >= FOLLOW_TRIES) return;
		let timer = window.setTimeout(() => {
			tries.current++;
			retry();
		}, FOLLOW_MS);
		return () => window.clearTimeout(timer);
	}, [waiting, machines.machines, retry]);
	let owner = useOwner();
	return <YourMachines owner={owner} machines={machines} />;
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
	// Off by default: without it, work reaches this machine only when its owner presses Build or
	// Run (apps/server/src/experiments/routes.ts runs pressed work on the presser's own connection).
	let [autoRun, setAutoRun] = useState(false);
	// Off by default too: shared, teammates may choose this machine and their work runs here as its owner.
	let [shared, setShared] = useState(false);
	let helpId = useId();
	let shareHelpId = useId();
	useEffect(() => {
		let abort = new AbortController();
		// Without a pairing, /machines lists the person's machines.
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
				{ autoRun, shared },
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
							<a className="btn btn-xs btn-outline" href="/machines">Go to your machines</a>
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
										Off: work runs here only when you press Build or Run. On: Chopin can also
										rebuild what you built when its document changes, and prototype passages you
										write.
									</p>
								</div>
								<div className="machines-auto">
									<label className="machines-auto-label">
										<input
											aria-describedby={shareHelpId}
											checked={shared}
											className="choice-control size-4 shrink-0"
											disabled={busy}
											onChange={event => setShared(event.target.checked)}
											type="checkbox"
										/>
										<span>Let teammates run their work on this machine</span>
									</label>
									<p className="machines-detail machines-auto-help" id={shareHelpId}>
										Off: nobody else's work runs here. On: teammates see this machine and can choose
										it for a document, and that document's replies, builds and runs then happen
										here, apart from your work, as the teammate who asked, with their own GitHub
										sign-in and AI accounts, never yours, in repositories you can push to too.
										Rebuilds and prototypes Chopin starts by itself stay yours. Change it any time
										on Machines.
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
			{url && label && <ConnectedMachines label={label} />}
		</MachinesFrame>
	);
}
