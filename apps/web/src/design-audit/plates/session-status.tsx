import { BuildCard } from "../../chat/run-card";
import { sessionStatus } from "../../session-status";
import { SessionStatusView } from "../../session-status-view";
import { AuditPlate, StateLabel } from "../frame";

import type { BuildRun } from "../../build-model";
import type { SessionState } from "../../session-status";

/** Every state a person sees a session in, with what the strip says of it. */
const STATES: Array<{ label: string; state: SessionState }> = [
	{ label: "Waiting in line", state: { kind: "waiting", position: 2 } },
	{ label: "A machine coming", state: { kind: "machine-coming", os: "linux" } },
	{ label: "No machine of its system", state: { kind: "no-machine", os: "windows" } },
	{ label: "No machine of its size", state: { kind: "no-machine-of-size", os: "linux" } },
	{ label: "No machine will start it", state: { kind: "unplaced" } },
	{ label: "Starting", state: { kind: "starting" } },
	{
		label: "Starting, after a stop",
		state: { kind: "starting", stopped: "Its AI provider's rate limit was reached" },
	},
	{ label: "Moved to another machine", state: { kind: "moved", why: "start-moved" } },
	{ label: "Resumed on another machine", state: { kind: "resumed" } },
	{ label: "Couldn't start", state: { kind: "failed-after-retries" } },
	{ label: "New starts paused", state: { kind: "breaker-open" } },
	{ label: "Reconnecting", state: { kind: "reconnecting" } },
	{ label: "No machine can run it", state: { kind: "no-capable", missing: "Verus" } },
];

const QUEUED: BuildRun = {
	id: "audit-queued-build",
	kind: "build",
	state: "queued",
	done: 0,
	total: 3,
	started: new Date(Date.now() - 2 * 60_000).toISOString(),
	pullRequests: [],
};

export function SessionStatusPlate() {
	return (
		<AuditPlate
			description="Where a session runs, one surface everywhere: the strip on Chat's composer, and the line in a waiting build's card. A glyph, the one fact, what comes next, and at most one action."
			item="session-status"
			title="Session status"
		>
			<div className="session-status-plate">
				{STATES.map(({ label, state }) => {
					let status = sessionStatus(state);
					return status && (
						<div className="flex flex-col gap-1" key={label}>
							<StateLabel>{label}</StateLabel>
							<div className="chat-composer relative">
								<SessionStatusView density="strip" onRetry={() => {}} status={status} />
								<div className="session-status-plate-field">Message chopin</div>
							</div>
						</div>
					);
				})}
				<div className="flex flex-col gap-1">
					<StateLabel>A build waiting in line</StateLabel>
					<BuildCard build={QUEUED} placement={sessionStatus({ kind: "waiting", position: 2 })} />
				</div>
			</div>
		</AuditPlate>
	);
}
