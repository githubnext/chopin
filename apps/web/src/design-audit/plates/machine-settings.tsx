import { MachineSettings } from "../../experiments/machine-settings";
import { AuditPlate, StateLabel } from "../frame";

import type { AppliedResources, HostSize, ResourceLimits } from "@chopin/protocol/connector";
import type { Machine, TeammateMachine } from "../../machine-summary";

import "../../experiments/machines.css";

const ONE_VCPU: HostSize = { processors: 12, memoryMib: 31_890, multiVcpu: false };
const SIZED: HostSize = { processors: 16, memoryMib: 65_536, multiVcpu: true };

/**
 * What a connector applies: the limits, and, from one that sizes agents apart, each kind's size and,
 * from one that runs builds at once, how many (`builds`, left out by one from before).
 */
function applied(
	limits: { cpus: number; memoryMib: number },
	planner: [1 | 2 | 4 | 8, number],
	build: [1 | 2 | 4 | 8, number],
	sized: { builds?: number } | false = {},
): AppliedResources {
	return {
		...limits,
		capped: true,
		agentProcessors: planner[0],
		agentMemoryMib: planner[1],
		...sized
			? {
				sizes: {
					planner: { processors: planner[0], memoryMib: planner[1] },
					build: { processors: build[0], memoryMib: build[1] },
				},
				...sized.builds ? { builds: sized.builds } : {},
			}
			: {},
	};
}

function own(host: HostSize, saved: ResourceLimits, report: AppliedResources): Machine {
	return {
		id: `audit-${JSON.stringify(saved)}`,
		label: "build-box",
		autoRun: false,
		createdAt: 0,
		lastSeenAt: 0,
		connected: true,
		reauthorize: false,
		version: "0.1.3",
		hostname: "build-box",
		platform: { os: "linux", arch: "x64" },
		agent: null,
		sandbox: { engine: "nvx", hypervisor: "kvm" },
		service: true,
		planner: false,
		favorite: false,
		shared: false,
		resources: { host, saved, applied: report },
	};
}

function teammates(
	host: HostSize,
	saved: ResourceLimits,
	report: AppliedResources,
): TeammateMachine {
	return {
		id: "audit-rack",
		label: "rack",
		teammate: true,
		owner: { login: "rival", avatarUrl: "" },
		repositories: ["octo-org/score"],
		connected: true,
		createdAt: 0,
		lastSeenAt: 0,
		version: "0.1.3",
		service: true,
		favorite: false,
		resources: { host, saved, applied: report },
	};
}

const SPECIMENS: { label: string; machine: Machine | TeammateMachine; owner?: string }[] = [
	{
		label: "Auto, where chopin gives each agent 1 vCPU",
		machine: own(
			ONE_VCPU,
			{},
			applied({ cpus: 12, memoryMib: 27_648 }, [1, 16_384], [1, 16_384], { builds: 1 }),
		),
	},
	{
		label: "Each Planner Medium, each build Auto, 4 builds at once",
		machine: own(
			SIZED,
			{ planner: { processors: 2, memoryMib: 4096 }, builds: 4 },
			applied({ cpus: 16, memoryMib: 59_392 }, [2, 4096], [8, 16_384], { builds: 4 }),
		),
	},
	{
		label: "A size the limits hold",
		machine: own(
			SIZED,
			{ cpus: 4, memoryMib: 8192, build: { processors: 4, memoryMib: 8192 } },
			applied({ cpus: 4, memoryMib: 8192 }, [4, 7168], [4, 7168], { builds: 1 }),
		),
	},
	{
		label: "Read by a teammate",
		machine: teammates(
			SIZED,
			{ build: { processors: 1, memoryMib: 2048 } },
			applied({ cpus: 16, memoryMib: 59_392 }, [8, 16_384], [1, 2048], { builds: 16 }),
		),
		owner: "rival",
	},
	{
		label: "A connector from before builds at once",
		machine: own(
			SIZED,
			{},
			applied({ cpus: 16, memoryMib: 59_392 }, [8, 16_384], [8, 16_384]),
		),
	},
	{
		label: "A connector from before sizes",
		machine: own(
			SIZED,
			{},
			applied({ cpus: 16, memoryMib: 59_392 }, [8, 16_384], [8, 16_384], false),
		),
	},
];

export function MachineSettingsPlate() {
	return (
		<AuditPlate
			description="A machine's Settings: its name, its CPU and memory limits, then the size of each Planner and each build as machine types: Auto chosen and what it gives, a named size chosen, one whose memory the limits can't hold, vCPUs held to what chopin gives, then how many builds run at once, Auto or chosen; a teammate reading them, and connectors from before builds at once and before sizes."
			item="machine-settings"
			title="Machine settings"
		>
			<div className="design-audit-machine-settings">
				{SPECIMENS.map(({ label, machine, owner }) => (
					<div key={label}>
						<StateLabel>{label}</StateLabel>
						<MachineSettings machine={machine} owner={owner} />
					</div>
				))}
			</div>
		</AuditPlate>
	);
}
