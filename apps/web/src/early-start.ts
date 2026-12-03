import { parseDocumentPath } from "@chopin/protocol/document-url";

/**
 * The code that opens a document's room as the page starts (`early-room.ts`), which only a page
 * whose address is a document loads, so the first JavaScript of every other page stays as it was.
 */
let started: Promise<typeof import("./early-room")> | undefined;

export function startEarlyRoom(pathname: string, search: string): void {
	if (!parseDocumentPath(pathname)?.slug) return;
	started = import("./early-room");
	void started.then(module => module.openEarlyRoom(pathname, search), () => {});
}

/** Act on the room the page opened as it started, if it opened one. */
export function withEarlyRoom(use: (module: typeof import("./early-room")) => void): void {
	void started?.then(use, () => {});
}
