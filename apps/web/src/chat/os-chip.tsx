/**
 * The composer's OS chip, beside the model pill, where the server runs a pool: the OS the
 * document's runner runs, with its mark, opening a menu. Until chopin is first asked to work on
 * the document (the server fixes the OS as the request is made, even while it waits for a
 * machine) the menu offers the two, the chosen one checked as the model pill's chosen model is,
 * and choosing one sets the document's OS for everyone in it; the room hears it back
 * (`session:runner`), so the chip shows what the server holds. From then on the OS is fixed
 * (`fixed`), and the menu says so and offers a new document on the other OS instead.
 */

import { Menu } from "@base-ui/react/menu";
import { ChevronIcon, LinuxIcon, WindowsIcon } from "@chopin/icons";

import { MenuCheck } from "./menu-check";

export type RunnerOs = "linux" | "windows";

const SYSTEMS = [
	{ os: "linux", name: "Linux", Icon: LinuxIcon },
	{ os: "windows", name: "Windows", Icon: WindowsIcon },
] as const;

export function osName(os: RunnerOs) {
	return os === "windows" ? "Windows" : "Linux";
}

/** The OS other than `os`, the one a new document is offered on once `os` is fixed. */
export function otherOs(os: RunnerOs): RunnerOs {
	return os === "windows" ? "linux" : "windows";
}

/** What the chip says of the document's OS: that it may still change, or how to use the other. */
export function osNote(os: RunnerOs, fixed: boolean) {
	return fixed
		? `Runs on ${osName(os)}. To use ${osName(otherOs(os))}, start a new document.`
		: `Runs on ${osName(os)}. Choose the OS before asking chopin to work on this document.`;
}

export function OsChip(
	{ os, fixed, lit = false, disabled, onChoose, onNewDocument }: {
		os: RunnerOs;
		/**
		 * chopin was asked to work on the document, even if that work still waits for a machine: its
		 * OS never changes again.
		 */
		fixed: boolean;
		/** The document's machine is on its way: the mark glows with the light on the composer's edge. */
		lit?: boolean;
		disabled: boolean;
		onChoose: (os: RunnerOs) => void;
		/** Starts a new document in the same project, on `os`, and opens it. */
		onNewDocument: (os: RunnerOs) => void;
	},
) {
	let { name, Icon } = SYSTEMS.find(system => system.os === os)!;
	return (
		<Menu.Root>
			<Menu.Trigger
				aria-label={`Runs on ${name}`}
				className="btn btn-sm btn-ghost composer-os-chip"
				data-fixed={fixed ? "" : undefined}
				data-lit={lit ? "" : undefined}
				data-press="none"
				disabled={disabled}
				title={osNote(os, fixed)}
			>
				<span aria-hidden="true" className="composer-os-mark">
					<Icon size={14} />
				</span>
				<span>{name}</span>
				<ChevronIcon aria-hidden="true" className="composer-model-chevron" size={12} />
			</Menu.Trigger>
			<Menu.Portal>
				<Menu.Positioner align="start" className="composer-os-positioner" side="top" sideOffset={4}>
					<Menu.Popup className="composer-os-menu">
						{fixed
							? <NewDocumentChoice onNewDocument={onNewDocument} os={os} />
							: <OsChoices onChoose={onChoose} os={os} />}
					</Menu.Popup>
				</Menu.Positioner>
			</Menu.Portal>
		</Menu.Root>
	);
}

export function OsChoices({ os, onChoose }: { os: RunnerOs; onChoose: (os: RunnerOs) => void }) {
	return (
		<Menu.Group>
			<Menu.GroupLabel className="composer-os-note">{osNote(os, false)}</Menu.GroupLabel>
			<Menu.RadioGroup
				onValueChange={value => {
					if (value !== os) onChoose(value as RunnerOs);
				}}
				value={os}
			>
				{SYSTEMS.map(system => (
					<Menu.RadioItem
						className="app-menu-item composer-os-item"
						closeOnClick
						key={system.os}
						value={system.os}
					>
						<system.Icon size={16} />
						<span>{system.name}</span>
						<Menu.RadioItemIndicator className="composer-os-check">
							<MenuCheck />
						</Menu.RadioItemIndicator>
					</Menu.RadioItem>
				))}
			</Menu.RadioGroup>
		</Menu.Group>
	);
}

/** The fixed OS said, and the one way to the other: a new document on it. */
export function NewDocumentChoice(
	{ os, onNewDocument }: { os: RunnerOs; onNewDocument: (os: RunnerOs) => void },
) {
	let other = SYSTEMS.find(system => system.os === otherOs(os))!;
	return (
		<Menu.Group>
			<Menu.GroupLabel className="composer-os-note">{osNote(os, true)}</Menu.GroupLabel>
			<Menu.Item
				className="app-menu-item composer-os-item"
				onClick={() => onNewDocument(other.os)}
			>
				<other.Icon size={16} />
				<span>New document on {other.name}</span>
			</Menu.Item>
		</Menu.Group>
	);
}
