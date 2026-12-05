import { useState } from "react";
import { LoaderIcon } from "@chopin/icons";

import { BuildStatusCard } from "../../build-view";
import { machineLight, useMachineLight } from "../../machine-light";
import { sessionStatus } from "../../session-status";
import { SessionStatusView } from "../../session-status-view";
import { AuditPlate, StateLabel } from "../frame";
import { ComposerSpecimen } from "./conversation";

import type { Session } from "@chopin/protocol";
import type { BuildCardLook } from "../../build-view";
import type { MachineLight } from "../../machine-light";
import type { SessionState } from "../../session-status";

/** The strip Chat's composer draws beside each light, from the session state the server's phase gives. */
const STRIPS: Record<MachineLight, SessionState> = {
	waiting: { kind: "waiting", position: 2 },
	starting: { kind: "machine-coming", os: "linux" },
	connecting: { kind: "starting" },
};

const LABELS: Record<MachineLight, string> = {
	waiting: "Waiting in line",
	starting: "A machine on its way",
	connecting: "Starting on the machine",
};

/** The composer with the strip for `state` in its banner slot and the light it brings. */
function LitComposer({ state, light }: { state: SessionState | undefined; light?: MachineLight }) {
	let status = state && sessionStatus(state);
	let drawn = useMachineLight(
		machineLight({
			phase: light,
			tone: status?.tone,
			arrived: false,
			connected: true,
			asked: true,
		}),
	);
	return (
		<ComposerSpecimen
			banner={status
				? {
					id: `machine-light-strip-${light}`,
					node: (
						<SessionStatusView
							density="strip"
							id={`machine-light-strip-${light}`}
							status={status}
						/>
					),
				}
				: undefined}
			light={drawn}
			os={{ os: "linux", fixed: true }}
		/>
	);
}

/** A queued build's card while the document's machine is on its way: Queued, and where it waits. */
function queuedCard(light: MachineLight): BuildCardLook {
	return {
		title: "Queued",
		count: "0 of 6 tasks",
		glyph: (
			<span aria-hidden="true" className="build-glyph">
				<LoaderIcon aria-hidden="true" className="build-glyph-quiet build-card-spin" />
			</span>
		),
		placement: sessionStatus({ kind: "waiting", position: 2 })!,
		segments: Array.from({ length: 6 }, () => "queued"),
		light,
	};
}

/** What the server says of the document's runner, step by step, and how the session stands with it. */
const STEPS: {
	label: string;
	phase: Session.Runner["phase"];
	state: SessionState | undefined;
	/** The room's socket is connected. */
	connected?: false;
	/** The person asked for the machine from this page: sent a message or comment, or pressed Build. */
	asked?: false;
}[] = [
	{ label: "No work", phase: undefined, state: undefined },
	{ label: "Waiting", phase: "waiting", state: STRIPS.waiting },
	{ label: "Starting", phase: "starting", state: STRIPS.starting },
	{ label: "Connecting", phase: "connecting", state: STRIPS.connecting },
	{ label: "Ready", phase: "ready", state: { kind: "running" } },
	{ label: "Couldn't start", phase: "connecting", state: { kind: "failed-after-retries" } },
	{ label: "Connection lost", phase: "connecting", state: STRIPS.connecting, connected: false },
	{ label: "Not asked here", phase: "starting", state: STRIPS.starting, asked: false },
];

/** The composer driven by the server's phase, as Chat drives it: press a phase to move it on. */
function LiveComposer() {
	let [step, setStep] = useState(0);
	let { phase, state, connected = true, asked = true } = STEPS[step]!;
	let status = state && sessionStatus(state);
	let drawn = useMachineLight(
		machineLight({
			phase,
			tone: status?.tone,
			arrived: state?.kind === "running",
			connected,
			asked,
		}),
	);
	return (
		<div className="machine-light-live" data-machine-light-live="">
			<div aria-label="The server says" className="machine-light-steps" role="group">
				{STEPS.map(({ label }, index) => (
					<button
						aria-pressed={index === step}
						className="btn btn-sm btn-ghost"
						key={label}
						onClick={() => setStep(index)}
						type="button"
					>
						{label}
					</button>
				))}
			</div>
			<ComposerSpecimen
				banner={status
					? {
						id: "machine-light-live-strip",
						node: (
							<SessionStatusView
								density="strip"
								id="machine-light-live-strip"
								onRetry={() => {}}
								status={status}
							/>
						),
					}
					: undefined}
				light={drawn}
				os={{ os: "linux", fixed: true }}
			/>
		</div>
	);
}

export function MachineLightPlate() {
	return (
		<AuditPlate
			description="While the server reports that the document's machine is on its way, a light runs around the composer's edge and the OS chip's mark glows; a queued build's card takes the same light and names no OS. The strip beside it says where the session stands, and the light goes out the moment the machine is ready or anything goes wrong."
			item="machine-light"
			title="Machine light"
		>
			<div className="bg-chat-pane machine-light-plate" data-machine-light-static="">
				{(["waiting", "starting", "connecting"] as const).map(light => (
					<div className="flex flex-col gap-2" data-machine-light-sample={light} key={light}>
						<StateLabel>{LABELS[light]}</StateLabel>
						<LitComposer light={light} state={STRIPS[light]} />
					</div>
				))}
				<div className="flex flex-col gap-2" data-machine-light-sample="queued-build">
					<StateLabel>A queued build</StateLabel>
					<BuildStatusCard announce={false} card={queuedCard("starting")} />
				</div>
			</div>
			<div className="bg-chat-pane machine-light-plate">
				<div className="flex flex-col gap-2">
					<StateLabel>Driven by the server's phase</StateLabel>
					<LiveComposer />
				</div>
			</div>
		</AuditPlate>
	);
}
