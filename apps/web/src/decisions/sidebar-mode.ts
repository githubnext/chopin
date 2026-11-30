import { safeLocalStorage } from "@chopin/editor/browser-storage";

import type { KeptStorage } from "@chopin/editor/browser-storage";

/** What the sidebar lists: the person's projects and their documents, or their open decisions. */
export type SidebarMode = "projects" | "decisions";

/** Kept in this browser, as the sidebar's width and fold are. */
export const SIDEBAR_MODE_KEY = "chopin:sidebar:mode";

export function readSidebarMode(
	storage: Pick<KeptStorage, "getItem"> = safeLocalStorage,
): SidebarMode {
	return storage.getItem(SIDEBAR_MODE_KEY) === "decisions" ? "decisions" : "projects";
}

export function writeSidebarMode(
	mode: SidebarMode,
	storage: Pick<KeptStorage, "setItem"> = safeLocalStorage,
): void {
	storage.setItem(SIDEBAR_MODE_KEY, mode);
}
