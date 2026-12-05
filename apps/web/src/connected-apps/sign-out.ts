import { safeSessionStorage } from "@chopin/editor/browser-storage";

import { listConnectedApps } from "./apps";

/** Where a sign-out leaves the names of the apps it disconnected, for the sign-in page to say. */
const SIGNED_OUT_APPS = "chopin:apps-disconnected-at-sign-out";
/** The sign-in page says so only this soon after the sign-out kept them. */
const SIGNED_OUT_FRESH_MS = 2 * 60_000;

/**
 * Keeps, before a sign-out, the names of the apps this browser approved, since its sign-out
 * disconnects them and nobody can ask once it's done; a reload the sign-out causes can come before
 * any code after it. Asking gives up after two seconds and never stops the sign-out. If the sign-out
 * fails, `forgetSignedOutApps` takes them back.
 */
export async function beforeSignOut(): Promise<void> {
	try {
		let names = (await listConnectedApps(AbortSignal.timeout(2_000)))
			.filter(app => app.thisSession)
			.map(app => app.name);
		if (names.length > 0) {
			safeSessionStorage.setItem(SIGNED_OUT_APPS, JSON.stringify({ names, at: Date.now() }));
		}
	} catch {
		// Not knowing which apps it disconnected never keeps anyone signed in.
	}
}

/** The apps a sign-out in this tab disconnected in the last two minutes, as it kept them. */
export function signedOutApps(now = Date.now()): string[] {
	try {
		let kept: unknown = JSON.parse(safeSessionStorage.getItem(SIGNED_OUT_APPS) ?? "null");
		if (!kept || typeof kept !== "object") return [];
		let { at, names } = kept as { at?: unknown; names?: unknown };
		if (typeof at !== "number" || now - at > SIGNED_OUT_FRESH_MS || now < at) return [];
		return Array.isArray(names) ? names.filter(name => typeof name === "string") : [];
	} catch {
		return [];
	}
}

/** Forgets them, once the sign-in page has said so or the sign-out failed. */
export function forgetSignedOutApps(): void {
	safeSessionStorage.removeItem(SIGNED_OUT_APPS);
}

/** What the sign-in page says of the apps a sign-out disconnected, or nothing for none. */
export function signedOutLine(names: readonly string[]): string | undefined {
	if (names.length === 0) return undefined;
	if (names.length === 1) {
		return `Signing out also disconnected ${
			names[0]
		}, which you approved in this browser. To use it again, connect it again from the app.`;
	}
	let list = new Intl.ListFormat("en", { type: "conjunction" }).format(names);
	return `Signing out also disconnected ${names.length} apps you approved in this browser: ${list}. To use one again, connect it again from the app.`;
}
