/** Whether a person keeps the Decisions view's cards collapsed: kept per person in this browser. */

import { safeLocalStorage } from "./browser-storage";

import type { KeptStorage } from "./browser-storage";

const key = (handle: string | undefined) => `chopin:decisions:collapsed:${handle ?? ""}`;

export function readCollapsedView(
	handle: string | undefined,
	storage: Pick<KeptStorage, "getItem"> = safeLocalStorage,
): boolean {
	return storage.getItem(key(handle)) === "on";
}

export function keepCollapsedView(
	handle: string | undefined,
	collapsed: boolean,
	storage: Pick<KeptStorage, "setItem"> = safeLocalStorage,
): void {
	storage.setItem(key(handle), collapsed ? "on" : "off");
}
