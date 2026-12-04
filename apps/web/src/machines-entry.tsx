import { Menu } from "@base-ui/react/menu";
import { Count } from "@chopin/editor/count";
import { focusIsFree } from "@chopin/editor/focus-return";
import { CloudIcon, MachineIcon, PlusIcon } from "@chopin/icons";
import { useLayoutEffect, useRef } from "react";

import { ago } from "./build-model";
import {
	machines as liveMachines,
	machinesLabel,
	newestFirst,
	summarizeLive,
	useLiveMachines,
} from "./machine-summary";

import { useNavigationDocument, useNavigationMenu } from "./navigation-shell";
import "./machines-entry.css";

import type { Machine } from "./machine-summary";
import type { ReactNode } from "react";

/** Where the Machines page's Add machine flow starts: Add a local machine, opened at once. */
const ADD_MACHINE_PATH = "/machines?add";

/**
 * The navigation's way to the person's machines. In the sidebar it opens a menu first: each of
 * their machines with its state, Add machine, and Manage machines for the full page. Nobody picks
 * one here: every machine takes work from the one line. Until there is a machine, and on a
 * phone's documents sheet, it is a link to /machines. Either way it shows how many are connected
 * out of all of them, with a dot while any is connected.
 */
export function MachinesEntry(
	{ current = false, placement }: { current?: boolean; placement: "sidebar" | "sheet" },
) {
	let [open, setOpen] = useNavigationMenu();
	let { navigationRevision } = useNavigationDocument();
	let live = useLiveMachines();
	let { error } = live;
	let list = live.machines?.toSorted(newestFirst);
	let summary = error ? undefined : summarizeLive(live);
	let label = machinesLabel(summary);
	let adornment = !!summary?.total && (
		<span aria-hidden="true" className="machines-entry-count">
			{summary.connected > 0 && <span className="status-dot" data-state="connected" />}
			<Count appearance="quiet" typography="metadata">
				{summary.connected}/{summary.total}
			</Count>
		</span>
	);
	// With no machine yet the page itself is the way in, so the entry goes straight there.
	if (placement === "sheet" || !list?.length) {
		return (
			<a
				aria-current={current ? "page" : undefined}
				aria-label={label}
				className={placement === "sheet"
					? "documents-sheet-link"
					: "project-sidebar-primary-action"}
				href="/machines"
			>
				<MachineIcon aria-hidden="true" className="machines-entry-icon" />
				<span className="truncate">Machines</span>
				{adornment}
			</a>
		);
	}
	return (
		<Menu.Root
			key={navigationRevision}
			open={open}
			onOpenChange={next => {
				setOpen(next);
				if (next) void liveMachines.load();
			}}
		>
			<Menu.Trigger
				aria-current={current ? "page" : undefined}
				aria-label={label}
				className="project-sidebar-primary-action machines-entry"
			>
				<MachineIcon aria-hidden="true" className="machines-entry-icon" />
				<span className="truncate">Machines</span>
				{adornment}
			</Menu.Trigger>
			<Menu.Portal>
				<Menu.Positioner
					align="start"
					className="machines-menu-positioner"
					side="top"
					sideOffset={4}
				>
					<MachinesMenuPopup>
						{[
							{ name: "Local", machines: list.filter(machine => !machine.service) },
							{ name: "Cloud", machines: list.filter(machine => machine.service) },
						].filter(group => group.machines.length).map(group => (
							<Menu.Group key={group.name}>
								<Menu.GroupLabel className="app-menu-label">{group.name}</Menu.GroupLabel>
								{group.machines.map(machine => (
									<Menu.LinkItem
										className="app-menu-item"
										closeOnClick
										href="/machines"
										key={machine.id}
									>
										<MachineMark machine={machine} />
										<span className="truncate" title={machine.label}>{machine.label}</span>
										<span className="app-menu-item-meta">{state(machine)}</span>
									</Menu.LinkItem>
								))}
							</Menu.Group>
						))}
						<Menu.Separator className="app-menu-separator" />
						<Menu.LinkItem className="app-menu-item" closeOnClick href={ADD_MACHINE_PATH}>
							<span aria-hidden="true" className="machines-menu-glyph">
								<PlusIcon />
							</span>
							Add machine
						</Menu.LinkItem>
						<Menu.LinkItem className="app-menu-item" closeOnClick href="/machines">
							<span aria-hidden="true" className="machines-menu-glyph">
								<MachineIcon />
							</span>
							Manage machines
						</Menu.LinkItem>
					</MachinesMenuPopup>
				</Menu.Positioner>
			</Menu.Portal>
		</Menu.Root>
	);
}

function MachinesMenuPopup({ children }: { children: ReactNode }) {
	let popup = useRef<HTMLDivElement>(null);
	let openedOn = useRef(location.href);
	useLayoutEffect(() => {
		let panel = popup.current;
		if (!panel) return;
		// Placement remeasures on resize, but a smaller scrollport can hide the focused row.
		let observer = new ResizeObserver(() => {
			let focused = document.activeElement;
			if (focused instanceof HTMLElement && panel.contains(focused)) {
				focused.scrollIntoView({ block: "nearest" });
			}
		});
		observer.observe(panel);
		return () => observer.disconnect();
	}, []);
	return (
		<Menu.Popup
			className="machines-menu"
			// The menu fades for 120ms; a machine button pressed meanwhile keeps its focus and its menu.
			finalFocus={() => openedOn.current === location.href && focusIsFree(popup.current)}
			ref={popup}
		>
			{children}
		</Menu.Popup>
	);
}

/** A machine's icon with its state as a dot on the corner, as the Machines page draws it. */
function MachineMark({ machine }: { machine: Machine }) {
	let Icon = machine.service ? CloudIcon : MachineIcon;
	let dot = machine.reauthorize
		? "reauthorize"
		: machine.connected
		? "connected"
		: "offline";
	return (
		<span aria-hidden="true" className="machines-menu-glyph">
			<Icon />
			<span className="status-dot machines-menu-dot" data-state={dot} />
		</span>
	);
}

/** A few quiet words on the row: connected, or when an offline machine was last seen. */
function state(machine: Machine) {
	if (machine.reauthorize) return "Needs reconnecting";
	if (machine.connected) return "Connected";
	let seen = ago(new Date(machine.lastSeenAt).toISOString(), Date.now());
	return seen ? `Last seen ${seen}` : "Offline";
}
