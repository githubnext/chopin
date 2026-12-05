import { PLANNER_NAME } from "@chopin/protocol/planner-name";

import type { ConnectedApp, ConnectedAppList } from "@chopin/protocol/connected-apps";

export class ConnectedAppsError extends Error {
	override name = "ConnectedAppsError";
	constructor(message: string, readonly status: number) {
		super(message);
	}
}

const UNREACHABLE = "Couldn't reach Chopin. Check your connection, then try again.";
const SIGNED_OUT = "Your Chopin session has ended. Sign in again to see your connected apps.";
const FAILED = "Something went wrong. Try again in a moment.";

async function answered(response: Promise<Response>): Promise<Response> {
	let reply: Response;
	try {
		reply = await response;
	} catch {
		throw new ConnectedAppsError(UNREACHABLE, 0);
	}
	if (!reply.ok) {
		throw new ConnectedAppsError(reply.status === 401 ? SIGNED_OUT : FAILED, reply.status);
	}
	return reply;
}

export async function listConnectedApps(signal?: AbortSignal): Promise<ConnectedApp[]> {
	let reply = await answered(fetch("/api/oauth/grants", { signal }));
	return ((await reply.json()) as ConnectedAppList).grants;
}

/** Ends the app's grant. One that has ended already, or is gone, is disconnected too. */
export async function disconnectApp(id: string): Promise<void> {
	try {
		await answered(fetch(`/api/oauth/grants/${encodeURIComponent(id)}`, { method: "DELETE" }));
	} catch (error) {
		if (error instanceof ConnectedAppsError && error.status === 404) return;
		throw error;
	}
}

/** Records that the person saw these apps, so no browser of theirs shows the notice again. */
export async function acknowledgeApps(ids: readonly string[]): Promise<void> {
	await Promise.all(ids.map(async id => {
		try {
			await answered(
				fetch(`/api/oauth/grants/${encodeURIComponent(id)}/acknowledge`, { method: "POST" }),
			);
		} catch (error) {
			// Ended meanwhile (404), or approved in this browser (409): nothing to acknowledge.
			if (error instanceof ConnectedAppsError && (error.status === 404 || error.status === 409)) {
				return;
			}
			throw error;
		}
	}));
}

/**
 * The apps the new-app notice is about: connected and not seen yet, in another browser session.
 * The browser that approved an app showed its consent page, so the notice is for the others.
 */
export function unseen(apps: readonly ConnectedApp[]): ConnectedApp[] {
	return apps.filter(app => !app.acknowledged && !app.thisSession);
}

/** What the app may do, in one line: "Can read and edit your documents". */
export function scopeLine(scopes: readonly string[]): string {
	let documents = scopes.includes("documents:write")
		? "Can read and edit your documents"
		: "Can read your documents";
	return scopes.includes("work:start")
		? `${documents}, and ask ${PLANNER_NAME} to work and start builds on your AI accounts`
		: documents;
}

const DAY_MS = 24 * 60 * 60_000;

function day(at: Date, now: Date, locale?: string): string {
	return at.toLocaleDateString(locale, {
		month: "short",
		day: "numeric",
		...(at.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
	});
}

/** When and where it was approved, and where its sign-in answer went. */
export function approvedLine(app: ConnectedApp, now: Date, locale?: string): string {
	let browser = app.thisSession ? "in this browser" : "in another browser";
	let place = app.loopback
		? app.thisSession ? "for an app on this computer" : "for an app on that computer"
		: app.redirectHost && `for ${app.redirectHost}`;
	let approved = `Approved ${day(new Date(app.approvedAt), now, locale)} ${browser}`;
	return place ? `${approved}, ${place}` : approved;
}

/**
 * When it was last used, to the hour: it moves only when the app refreshes its access, which an
 * app at work does at least once an hour.
 */
export function usedLine(app: ConnectedApp, now: Date, locale?: string): string {
	let at = new Date(app.lastUsedAt);
	let hours = Math.floor((now.getTime() - at.getTime()) / (60 * 60_000));
	if (hours < 1) return "Used in the last hour";
	if (hours < 24) return `Last used ${hours === 1 ? "an hour" : `${hours} hours`} ago`;
	if (now.getTime() - at.getTime() < 7 * DAY_MS) {
		let days = Math.floor((now.getTime() - at.getTime()) / DAY_MS);
		return `Last used ${days === 1 ? "a day" : `${days} days`} ago`;
	}
	return `Last used ${day(at, now, locale)}`;
}

/** The new-app notice's title: one app by name, several by count. */
export function noticeTitle(apps: readonly ConnectedApp[]): string {
	return apps.length === 1
		? `${apps[0]!.name} was connected to your Chopin account`
		: `${apps.length} apps were connected to your Chopin account`;
}
