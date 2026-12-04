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
 * One OS's runners: the size each is made at in vCPUs and memory, a slider over the sizes it may be
 * made at (an operator's to move; everyone else reads it), and how many are active, ready as
 * spares, and how many documents wait for one now.
 */
function RunnerCard(
	{ os, cores, count, operator, disabled, onChange }: {
		os: RunnerOs;
		cores: number;
		count: PoolCount | undefined;
		operator: boolean;
		disabled: boolean;
		onChange: (cores: number) => void;
	},
) {
	let headingId = useId();
	let { name } = SYSTEMS[os];
	let stops = RUNNER_CORES[os];
	return (
		<div className="runner-card" data-os={os}>
			<div className="runner-card-head">
				<h3 className="runner-card-title" id={headingId}>Each {name} runner</h3>
				<p className="runner-card-readout">
					<span>
						<strong>{cores}</strong> vCPU
					</span>
					<span>
						<strong>{cores * GB_PER_CORE}</strong> GB RAM
					</span>
				</p>
			</div>
			<div className="runner-card-size">
				<Slider
					aria-labelledby={headingId}
					disabled={!operator || disabled}
					max={stops.length - 1}
					min={0}
					onValueChange={value => onChange(stops[value] ?? cores)}
					step={1}
					value={Math.max(0, stops.indexOf(cores))}
					valueText={value => {
						let size = sizeWords(stops[value] ?? cores);
						return `${size.cpus}, ${size.memory}`;
					}}
				/>
				<ol aria-hidden="true" className="runner-card-stops">
					{stops.map(stop => <li data-chosen={stop === cores || undefined} key={stop}>{stop}</li>)}
				</ol>
			</div>
			<dl className="runner-card-counts">
				<div>
					<dt>Active</dt>
					<dd>{count?.runners ?? 0}</dd>
				</div>
				<div>
					<dt>Ready spares</dt>
					<dd>{count?.spares ?? 0}</dd>
				</div>
				<div>
					<dt>Waiting</dt>
					<dd>{count?.waiting ?? 0}</dd>
				</div>
			</dl>
		</div>
	);
}

/**
 * The server's pool on the Machines page: Linux or Windows, chosen as the document's view is, then
 * that OS's runners in one card. An operator moves either size and saves both at once with one
 * Save; an OS with a size not saved yet is marked.
 */
export function RunnerPool({ pool, onSaved }: { pool: PoolGroup; onSaved: () => void }) {
	let headingId = useId();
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
		<section aria-labelledby={headingId} className="runner-pool">
			<h2 className="sr-only" id={headingId}>Runners</h2>
			<div aria-label="Runner OS" className="runner-os-switch" role="group">
				{(["linux", "windows"] as const).map(value => {
					let { name, Icon } = SYSTEMS[value];
					let unsaved = changed.includes(value);
					return (
						<button
							aria-label={unsaved ? `${name}, not saved` : name}
							aria-pressed={os === value}
							className={`btn btn-md gap-1.5 transition-[background-color,box-shadow,color] ${
								os === value
									? "bg-ground font-medium text-gray-800"
									: "text-text-tertiary hover:bg-hover"
							}`}
							key={value}
							onClick={() => setOs(value)}
							type="button"
						>
							<Icon size={16} />
							{name}
							{unsaved && <span aria-hidden="true" className="runner-os-unsaved" />}
						</button>
					);
				})}
			</div>
			<RunnerCard
				cores={shown[os]}
				count={pool.counts.find(value => value.os === os)}
				disabled={busy}
				key={os}
				onChange={cores =>
					setChosen(current => ({ ...current, [os]: { from: pool.sizes[os], to: cores } }))}
				operator={!!pool.operator}
				os={os}
			/>
			{pool.operator && (
				<div className="runner-pool-actions">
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
