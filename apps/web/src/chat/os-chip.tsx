/**
 * The composer's OS chip, beside the model pill, where the server runs a pool: the OS the
 * document's runner runs, with its mark, opening a menu of the two, the chosen one checked as the
 * model pill's chosen model is. Choosing one sets the document's OS for everyone in it; the room
 * hears it back (`session:runner`), so the chip shows what the server holds.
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

export function OsChip(
	{ os, disabled, onChoose }: {
		os: RunnerOs;
		disabled: boolean;
		onChoose: (os: RunnerOs) => void;
	},
) {
	let { name, Icon } = SYSTEMS.find(system => system.os === os)!;
	return (
		<Menu.Root>
			<Menu.Trigger
				aria-label={`Runs on ${name}`}
				className="btn btn-sm btn-ghost composer-os-chip"
				data-press="none"
				disabled={disabled}
				title={`Runs on ${name}`}
			>
				<Icon size={14} />
				<span>{name}</span>
				<ChevronIcon aria-hidden="true" className="composer-model-chevron" size={12} />
			</Menu.Trigger>
			<Menu.Portal>
				<Menu.Positioner align="start" className="composer-os-positioner" side="top" sideOffset={4}>
					<Menu.Popup className="composer-os-menu">
						<OsChoices onChoose={onChoose} os={os} />
					</Menu.Popup>
				</Menu.Positioner>
			</Menu.Portal>
		</Menu.Root>
	);
}

export function OsChoices({ os, onChoose }: { os: RunnerOs; onChoose: (os: RunnerOs) => void }) {
	return (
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
	);
}
