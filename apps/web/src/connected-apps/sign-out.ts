import { safeSessionStorage } from "@chopin/editor/browser-storage";

import { listConnectedApps } from "./apps";

/** Where a sign-out leaves the names of the apps it disconnected, for the sign-in page to say. */
const SIGNED_OUT_APPS = "chopin:apps-disconnected-at-sign-out";

/**
 * Asks, before a sign-out, which apps this browser approved, since its sign-out disconnects them and
 * nobody can ask once it's done. The function it returns keeps their names for the sign-in page;
 * call it only once the sign-out succeeded. Asking gives up after two seconds and never stops the
 * sign-out.
 */
export async function beforeSignOut(): Promise<() => void> {
	let names: string[] = [];
	try {
		names = (await listConnectedApps(AbortSignal.timeout(2_000)))
			.filter(app => app.thisSession)
			.map(app => app.name);
	} catch {
		// Not knowing which apps it disconnected never keeps anyone signed in.
	}
	return () => {
		if (names.length > 0) safeSessionStorage.setItem(SIGNED_OUT_APPS, JSON.stringify(names));
	};
}

/** The apps a sign-out in this tab disconnected, as it kept them. */
export function signedOutApps(): string[] {
	try {
		let names: unknown = JSON.parse(safeSessionStorage.getItem(SIGNED_OUT_APPS) ?? "[]");
		return Array.isArray(names) ? names.filter(name => typeof name === "string") : [];
	} catch {
		return [];
	}
}

/** Forgets them once the sign-in page has said so, so a reload doesn't say it again. */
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
