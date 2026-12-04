import { ServerIcon } from "@chopin/icons";

/** The navigation's way to the Runners page, where everyone reads the server's runners. */
export function RunnersEntry(
	{ current = false, placement }: { current?: boolean; placement: "sidebar" | "sheet" },
) {
	return (
		<a
			aria-current={current ? "page" : undefined}
			className={placement === "sheet" ? "documents-sheet-link" : "project-sidebar-primary-action"}
			href="/runners"
		>
			<ServerIcon aria-hidden="true" className="runners-entry-icon" />
			<span className="truncate">Runners</span>
		</a>
	);
}
