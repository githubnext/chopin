import { ProgressRingIcon } from "@chopin/icons";

import { BuildStatusCard } from "../../build-view";
import { AuditPlate, StateLabel } from "../frame";

import type { TaskState } from "../../build-model";

/** `done` completed tasks, the next one running, the rest still to start. */
function segments(total: number, done: number): TaskState[] {
	return Array.from(
		{ length: total },
		(_, index) => index < done ? "completed" : index === done ? "in_progress" : "queued",
	);
}

function card(total: number, done: number) {
	return {
		title: "Building",
		count: `${done} of ${total} tasks`,
		glyph: (
			<span aria-hidden="true" className="build-glyph">
				<ProgressRingIcon progress={Math.max(done / total, 0.08)} />
			</span>
		),
		activity: "Running the verifier",
		segments: segments(total, done),
	};
}

export function BuildStatusPlate() {
	return (
		<AuditPlate
			description="The Build view's status card, with one segment per task, as wide as its frame: drag the frame's corner to narrow it, as a narrow Build pane does."
			item="build-status"
			title="Build status"
		>
			<div className="design-audit-build-status" data-build-status-frame="">
				<StateLabel>A few tasks</StateLabel>
				<BuildStatusCard announce={false} card={card(6, 2)} />
				<StateLabel>Many tasks</StateLabel>
				<BuildStatusCard announce={false} card={card(64, 21)} />
				<StateLabel>Very many tasks</StateLabel>
				<BuildStatusCard announce={false} card={card(240, 90)} />
			</div>
		</AuditPlate>
	);
}
