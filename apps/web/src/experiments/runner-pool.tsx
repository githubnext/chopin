import { useId, useState } from "react";
import { LinuxIcon, WindowsIcon } from "@chopin/icons";
import { Slider } from "@chopin/visuals/slider";
import { GB_PER_CORE, RUNNER_CORES } from "@chopin/protocol/pool-size";
import type { RunnerOs } from "@chopin/protocol/pool-size";
import { TerminalAlert } from "../terminal-alert";

import type { PoolCount, PoolGroup } from "../machine-summary";

/** A runner size as the Machines page says it: its vCPUs and its memory. */
export function sizeWords(cores: number): { cpus: string; memory: string } {
	return { cpus: `${cores} vCPU`, memory: `${cores * GB_PER_CORE} GB RAM` };
}

/**
 * What an OS's connected VMs were made at, where that isn't the size set for new ones: a size set
 * reaches only the VMs the next pool deploy makes, so those keep theirs until then. Nothing where
 * they all agree.
 */
export function sizeNote(
	cores: number,
	made: readonly { cores: number; machines: number }[] = [],
): string | undefined {
	let other = made.filter(value => value.cores !== cores);
	if (!other.length) return;
	let vms = other.map(value =>
		`${value.machines} ${value.machines === 1 ? "VM" : "VMs"} at ${value.cores} vCPU`
	);
	let listed = vms.length > 1 ? `${vms.slice(0, -1).join(", ")} and ${vms.at(-1)}` : vms[0];
	return `${listed}; new VMs are ${cores} vCPU after the next pool deploy`;
}

const SYSTEMS = {
	linux: { name: "Linux", Icon: LinuxIcon },
	windows: { name: "Windows", Icon: WindowsIcon },
} as const;

/** Set the pool's runner sizes, as an operator does. Rejects with the server's code. */
async function saveSizes(sizes: Partial<Record<RunnerOs, number>>) {
	let response = await fetch("/api/pool/sizes", {
		method: "PUT",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(sizes),
	});
	if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error);
}

/**
 * One OS's runners: the size each is made at, its vCPUs and memory large at the row's end, the
 * shared slider over the sizes it may be made at with a stop drawn at each and the sizes under them
 * (an operator's to move; everyone else reads it), then how many of them run a launch, how many
 * idle, ready for the next, and how many launches are queued for one.
 */
function RunnerCard(
	{ id, os, cores, saved, count, operator, disabled, onChange }: {
		id: string;
		os: RunnerOs;
		cores: number;
		/** The size saved for new VMs, which the next pool deploy makes them at. */
		saved: number;
		count: PoolCount | undefined;
		operator: boolean;
		disabled: boolean;
		onChange: (cores: number) => void;
	},
) {
	let labelId = useId();
	let { name } = SYSTEMS[os];
	let stops = RUNNER_CORES[os];
	let index = Math.max(0, stops.indexOf(cores));
	let note = sizeNote(saved, count?.made);
	return (
		<section aria-label={`${name} runners`} className="runner-size-card" data-os={os} id={id}>
			<div className="runner-size-top">
				<span className="runner-size-label" id={labelId}>Each {name} runner</span>
				<span className="runner-size-readout">
					<span>
						<span className="runner-size-number">{cores}</span> vCPU
					</span>
					<span>
						<span className="runner-size-number">{cores * GB_PER_CORE}</span> GB RAM
					</span>
				</span>
			</div>
			{note && <p className="runner-size-note">{note}</p>}
			<div className="runner-size-scale">
				<Slider
					aria-labelledby={labelId}
					disabled={!operator || disabled}
					max={stops.length - 1}
					min={0}
					onValueChange={value => onChange(stops[value] ?? cores)}
					step={1}
					value={index}
					valueText={value => {
						let size = sizeWords(stops[value] ?? cores);
						return `${size.cpus}, ${size.memory}`;
					}}
				/>
				<span aria-hidden="true" className="runner-size-stops">
					{stops.map((stop, at) => (
						<span className="runner-size-stop" data-on={at <= index || undefined} key={stop} />
					))}
				</span>
				<span aria-hidden="true" className="runner-size-ticks">
					{stops.map((stop, at) => (
						<span className="runner-size-tick" data-chosen={at === index || undefined} key={stop}>
							{stop}
						</span>
					))}
				</span>
			</div>
			<dl className="runner-size-counts">
				<div>
					<dt>Running</dt>
					<dd>{count?.runners ?? 0}</dd>
				</div>
				<div>
					<dt>Idle</dt>
					<dd>{count?.spares ?? 0}</dd>
				</div>
				<div>
					<dt>Queued</dt>
					<dd>{count?.waiting ?? 0}</dd>
				</div>
			</dl>
		</section>
	);
}

/**
 * The server's pool on the Machines page: a size for each system's runners, one system at a time
 * as GitHub's runner setup asks for the platform first, chosen on a segmented control, then that
 * system's runners in one card. An operator moves either size and saves both at once with one
 * Save under the card; a system with a size not saved yet is marked.
 */
export function RunnerPool({ pool, onSaved }: { pool: PoolGroup; onSaved: () => void }) {
	let headingId = useId();
	let cardId = useId();
	let [os, setOs] = useState<RunnerOs>("linux");
	// Each size moved here, with the size it was moved from: it stays shown, saving included, until
	// the page reads a size other than that one back, the saved one or another operator's, so the
	// slider never jumps back first.
	let [chosen, setChosen] = useState<Partial<Record<RunnerOs, { from: number; to: number }>>>({});
	let [busy, setBusy] = useState(false);
	let [failed, setFailed] = useState<string>();
	let sized = (os: RunnerOs) => {
		let moved = chosen[os];
		return moved && moved.from === pool.sizes[os] ? moved.to : pool.sizes[os];
	};
	let shown = { linux: sized("linux"), windows: sized("windows") };
	let changed = (["linux", "windows"] as const).filter(value => shown[value] !== pool.sizes[value]);
	let save = async () => {
		if (busy || !changed.length) return;
		setBusy(true);
		setFailed(undefined);
		try {
			await saveSizes(Object.fromEntries(changed.map(value => [value, shown[value]])));
			onSaved();
		} catch (error) {
			setFailed(
				error instanceof Error && error.message === "operator-required"
					? "Only an operator can change the runner sizes."
					: "Couldn't save the runner sizes. Check your connection, then try again.",
			);
		} finally {
			setBusy(false);
		}
	};
	return (
		<section aria-labelledby={headingId} className="runner-size">
			<h2 className="sr-only" id={headingId}>Runners</h2>
			<div aria-label="Runner OS" className="runner-os-switch" role="group">
				{(["linux", "windows"] as const).map(value => {
					let { name, Icon } = SYSTEMS[value];
					let unsaved = changed.includes(value);
					return (
						<button
							aria-controls={cardId}
							aria-label={unsaved ? `${name}, not saved` : name}
							aria-pressed={os === value}
							className="btn btn-sm runner-os-option"
							data-chosen={os === value || undefined}
							key={value}
							onClick={() => setOs(value)}
							type="button"
						>
							<Icon size={16} />
							{name}
							{unsaved && <span aria-hidden="true" className="runner-os-edited" />}
						</button>
					);
				})}
			</div>
			<RunnerCard
				cores={shown[os]}
				count={pool.counts.find(value => value.os === os)}
				disabled={busy}
				id={cardId}
				key={os}
				onChange={cores =>
					setChosen(current => ({ ...current, [os]: { from: pool.sizes[os], to: cores } }))}
				operator={!!pool.operator}
				os={os}
				saved={pool.sizes[os]}
			/>
			{pool.operator && (
				<div className="runner-size-foot">
					<button
						className="btn btn-md btn-primary"
						disabled={busy || !changed.length}
						onClick={() => void save()}
						type="button"
					>
						{busy ? "Saving…" : "Save"}
					</button>
				</div>
			)}
			{failed && <TerminalAlert className="text-sm text-destructive-ink">{failed}</TerminalAlert>}
		</section>
	);
}
