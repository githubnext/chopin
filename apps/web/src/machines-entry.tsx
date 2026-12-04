import { MachineIcon } from "@chopin/icons";

/** The navigation's way to the Machines page, where everyone reads the server's pool. */
export function MachinesEntry(
	{ current = false, placement }: { current?: boolean; placement: "sidebar" | "sheet" },
) {
	return (
		<a
			aria-current={current ? "page" : undefined}
			className={placement === "sheet" ? "documents-sheet-link" : "project-sidebar-primary-action"}
			href="/machines"
		>
			<MachineIcon aria-hidden="true" className="machines-entry-icon" />
			<span className="truncate">Machines</span>
		</a>
	);
}
