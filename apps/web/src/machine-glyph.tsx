import { CloudIcon, MachineIcon } from "@chopin/icons";

import { machineState } from "./machine-placement";

import "./machine-glyph.css";

import type { OwnMachine } from "./machine-placement";

/**
 * A machine as an icon with its state as a dot on the icon's corner: the cloud icon for one the
 * background service runs, the laptop otherwise. The dot is the shared status dot (`.status-dot`).
 */
export function MachineGlyph(
	{ machine }: { machine: Pick<OwnMachine, "service" | "connected" | "reauthorize"> },
) {
	let Icon = machine.service ? CloudIcon : MachineIcon;
	return (
		<span aria-hidden="true" className="machine-glyph">
			<Icon size={16} />
			<span className="status-dot machine-glyph-dot" data-state={machineState(machine)} />
		</span>
	);
}
