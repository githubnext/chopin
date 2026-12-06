import { useState } from "react";
import { NO_MACHINE } from "../build-model";
import { BuildPlanButton } from "../build-plan-button";
import { sessionReason } from "../session-status";
import { AuditPlate } from "./frame";

import type { BuildPlan } from "../build-plan-button";
import type { BuildBlocker } from "../build-blockers";

let noop = () => {};
let build: BuildPlan = {
	look: { kind: "plan", blocked: "Waiting on investigations" },
	tabReady: false,
	busy: false,
	press: noop,
	cancel: async () => {},
	rebuild: noop,
	rebuilding: false,
	reload: noop,
};
let investigations: BuildBlocker[] = [
	{ kind: "investigation", id: "startup", title: "Compare cold-start times" },
	{ kind: "investigation", id: "memory", title: "Measure cache memory usage" },
];

export function BuildBlockerAudit() {
	let [selected, setSelected] = useState("");
	return (
		<AuditPlate
			item="build-blockers"
			title="Build blockers"
			description="Production capsules and named blockers. Hover or click, then select a row."
		>
			<div className="flex flex-wrap items-center gap-3">
				{[investigations.slice(0, 1), investigations].map((items, index) => (
					<BuildPlanButton
						blockers={items}
						build={build}
						canEdit
						key={index}
						onBlockerSelect={item => setSelected(`Open: ${item.title}`)}
						onHover={noop}
						onOpen={noop}
					/>
				))}
			</div>
			<div className="mt-3 flex flex-wrap items-center gap-3">
				<BuildPlanButton
					build={{
						...build,
						look: {
							kind: "plan",
							blocked: sessionReason({ kind: "waiting", position: 2 }),
						},
					}}
					canEdit
					onHover={noop}
					onOpen={noop}
				/>
				<BuildPlanButton
					build={{
						...build,
						look: { kind: "stopped", retry: true, tip: `${NO_MACHINE}.` },
					}}
					canEdit
					onHover={noop}
					onOpen={noop}
				/>
			</div>
			<p className="m-0 mt-2 text-sm text-text-secondary" role="status">{selected}</p>
		</AuditPlate>
	);
}
