import { safeSessionStorage } from "@chopin/editor/browser-storage";

import { listConnectedApps } from "./apps";

import type { LogoutOutcome } from "../api";

/** Where a sign-out leaves the names of the apps it disconnected, for the sign-in page to say. */
const SIGNED_OUT_APPS = "chopin:apps-disconnected-at-sign-out";
/** The sign-in page says so only this soon after the sign-out kept them. */
const SIGNED_OUT_FRESH_MS = 2 * 60_000;

/**
 * Keeps, before a sign-out, the names of the apps this browser approved, since its sign-out
 * disconnects them and nobody can ask once it's done; a reload the sign-out causes can come before
 * any code after it. Signing out `everywhere` keeps every app the person approved, in any browser,
 * and that it was asked for, whether or not they had any apps; only `signedOutEverywhere` saying
 * that a server signed out (`settleSignOutEverywhere`) lets the sign-in page say every sign-in ended,
 * so a reload that comes first reads as unconfirmed. Asking gives up after two seconds and never
 * stops the sign-out. If the sign-out fails, `forgetSignedOutApps` takes them back.
 */
export async function beforeSignOut(everywhere = false): Promise<void> {
	// Whatever an earlier sign-out kept is not this one's to say.
	forgetSignedOutApps();
	let names: string[] = [];
	try {
		names = (await listConnectedApps(AbortSignal.timeout(2_000)))
			.filter(app => everywhere || app.thisSession)
			.map(app => app.name);
	} catch {
		// Not knowing which apps it disconnected never keeps anyone signed in.
	}
	if (names.length > 0 || everywhere) {
		safeSessionStorage.setItem(
			SIGNED_OUT_APPS,
			JSON.stringify({ names, at: Date.now(), ...everywhere ? { everywhere: "asked" } : {} }),
		);
	}
}

/**
 * Notes how signing out everywhere ended (`Api.logout`): `signed-out`, a server's own 204, is the
 * one outcome the sign-in page says every sign-in ended for, naming the apps kept before it;
 * `unconfirmed` is this browser signed out without knowing about the others, and names none.
 */
export function settleSignOutEverywhere(outcome: LogoutOutcome): void {
	let names = outcome === "signed-out" ? signedOutApps() : [];
	safeSessionStorage.setItem(
		SIGNED_OUT_APPS,
		JSON.stringify({
			names,
			at: Date.now(),
			everywhere: outcome === "signed-out" ? "confirmed" : "unconfirmed",
		}),
	);
}

/**
 * How a sign-out everywhere in this tab in the last two minutes went, as it kept it: `asked` until a
 * server answered, so a reload before then never says more than this browser is signed out.
 */
export type SignedOutEverywhere = "asked" | "confirmed" | "unconfirmed";

/** The apps a sign-out in this tab disconnected in the last two minutes, as it kept them. */
export function signedOutApps(now = Date.now()): string[] {
	return read(now)?.names ?? [];
}

/** Whether a sign-out in this tab in the last two minutes was everywhere, and how it ended. */
export function signedOutEverywhere(now = Date.now()): SignedOutEverywhere | undefined {
	return read(now)?.everywhere;
}

function read(now: number): { names: string[]; everywhere?: SignedOutEverywhere } | undefined {
	try {
		let stored: unknown = JSON.parse(safeSessionStorage.getItem(SIGNED_OUT_APPS) ?? "null");
		if (!stored || typeof stored !== "object") return undefined;
		let { at, everywhere, names } = stored as {
			at?: unknown;
			everywhere?: unknown;
			names?: unknown;
		};
		if (typeof at !== "number" || now - at > SIGNED_OUT_FRESH_MS || now < at) return undefined;
		return {
			names: Array.isArray(names) ? names.filter(name => typeof name === "string") : [],
			...everywhere === "asked" || everywhere === "confirmed" || everywhere === "unconfirmed"
				? { everywhere }
				: {},
		};
	} catch {
		return undefined;
	}
}

/** Forgets them, once the sign-in page has said so or the sign-out failed. */
export function forgetSignedOutApps(): void {
	safeSessionStorage.removeItem(SIGNED_OUT_APPS);
}

/**
 * What the sign-in page says of a sign-out: the apps it disconnected, or nothing for none; and after
 * signing out everywhere, that every sign-in ended, or that Chopin couldn't confirm it.
 */
export function signedOutLine(
	names: readonly string[],
	everywhere?: SignedOutEverywhere,
): string | undefined {
	if (everywhere === "asked" || everywhere === "unconfirmed") {
		return "You're signed out of Chopin in this browser, but Chopin couldn't confirm that you're signed out everywhere. To be sure, sign in, then choose Sign out everywhere again.";
	}
	if (everywhere === "confirmed") {
		let signedOut = "You're signed out of Chopin everywhere";
		if (names.length === 0) return `${signedOut}.`;
		if (names.length === 1) {
			return `${signedOut}, and ${
				names[0]
			}, which you approved, is disconnected. To use it again, connect it again from the app.`;
		}
		return `${signedOut}, and the ${names.length} apps you approved are disconnected: ${
			list(names)
		}. To use one again, connect it again from the app.`;
	}
	if (names.length === 0) return undefined;
	if (names.length === 1) {
		return `Signing out also disconnected ${
			names[0]
		}, which you approved in this browser. To use it again, connect it again from the app.`;
	}
	return `Signing out also disconnected ${names.length} apps you approved in this browser: ${
		list(names)
	}. To use one again, connect it again from the app.`;
}

function list(names: readonly string[]): string {
	return new Intl.ListFormat("en", { type: "conjunction" }).format(names);
}
