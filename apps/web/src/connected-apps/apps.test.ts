import { afterEach, describe, expect, test } from "bun:test";

import { approvedLine, noticeTitle, scopeLines, unseen, usedLine } from "./apps";
import { safeSessionStorage } from "@chopin/editor/browser-storage";

import {
	beforeSignOut,
	forgetSignedOutApps,
	settleSignOutEverywhere,
	signedOutApps,
	signedOutEverywhere,
	signedOutLine,
} from "./sign-out";

import type { ConnectedApp } from "@chopin/protocol/connected-apps";

const NOW = new Date("2026-09-03T12:00:00.000Z");

const ATOMIC: ConnectedApp = {
	id: "grant-1",
	name: "Atomic",
	redirectHost: "127.0.0.1:43123",
	loopback: true,
	scopes: ["documents:read", "documents:write"],
	approvedAt: "2026-09-01T12:00:00.000Z",
	lastUsedAt: "2026-09-03T11:20:00.000Z",
	thisSession: false,
	acknowledged: false,
};

describe("the new-app notice", () => {
	test("is about apps not seen yet that another browser approved", () => {
		let seen = { ...ATOMIC, id: "grant-2", acknowledged: true };
		let approvedHere = { ...ATOMIC, id: "grant-3", thisSession: true };
		expect(unseen([ATOMIC, seen, approvedHere]).map(app => app.id)).toEqual(["grant-1"]);
	});

	test("names one app, and counts several", () => {
		expect(noticeTitle([ATOMIC])).toBe("Atomic was connected to your Chopin account");
		expect(noticeTitle([ATOMIC, { ...ATOMIC, id: "grant-2", name: "VS Code" }])).toBe(
			"2 apps were connected to your Chopin account",
		);
	});
});

describe("a connected app's lines", () => {
	test("say what it may do, in the consent page's words, a line per scope", () => {
		expect(scopeLines(["documents:read"])).toEqual(["Read your documents and their decisions"]);
		expect(scopeLines(["work:start", "documents:write", "documents:read"])).toEqual([
			"Read your documents and their decisions",
			"Create and edit documents, answer decisions, and set what a document needs",
			"Ask chopin to work and start builds, on your AI accounts",
		]);
	});

	test("say where it was approved and where its answer went", () => {
		expect(approvedLine(ATOMIC, NOW, "en-US")).toBe(
			"Approved Sep 1 in another browser, for an app on that computer",
		);
		expect(approvedLine({ ...ATOMIC, thisSession: true }, NOW, "en-US")).toBe(
			"Approved Sep 1 in this browser, for an app on this computer",
		);
		expect(
			approvedLine(
				{
					...ATOMIC,
					loopback: false,
					redirectHost: "vscode.dev",
					approvedAt: "2025-12-30T12:00:00.000Z",
				},
				NOW,
				"en-US",
			),
		).toBe("Approved Dec 30, 2025 in another browser, for vscode.dev");
		expect(approvedLine({ ...ATOMIC, loopback: false, redirectHost: "" }, NOW, "en-US")).toBe(
			"Approved Sep 1 in another browser",
		);
	});

	test("say when it was last used, to the hour", () => {
		expect(usedLine(ATOMIC, NOW)).toBe("Used in the last hour");
		expect(usedLine({ ...ATOMIC, lastUsedAt: "2026-09-03T10:59:00.000Z" }, NOW)).toBe(
			"Last used an hour ago",
		);
		expect(usedLine({ ...ATOMIC, lastUsedAt: "2026-09-03T02:00:00.000Z" }, NOW)).toBe(
			"Last used 10 hours ago",
		);
		expect(usedLine({ ...ATOMIC, lastUsedAt: "2026-09-01T11:00:00.000Z" }, NOW)).toBe(
			"Last used 2 days ago",
		);
		expect(usedLine({ ...ATOMIC, lastUsedAt: "2026-08-20T12:00:00.000Z" }, NOW, "en-US")).toBe(
			"Last used Aug 20",
		);
	});
});

describe("the sign-in page after a sign-out", () => {
	test("names the apps the sign-out disconnected", () => {
		expect(signedOutLine([])).toBeUndefined();
		expect(signedOutLine(["atomic"])).toBe(
			"Signing out also disconnected atomic, which you approved in this browser. To use it again, connect it again from the app.",
		);
		expect(signedOutLine(["atomic", "VS Code", "Claude Code"])).toBe(
			"Signing out also disconnected 3 apps you approved in this browser: atomic, VS Code, and Claude Code. To use one again, connect it again from the app.",
		);
	});
});

describe("the sign-in page after signing out everywhere", () => {
	test("says every sign-in ended, with every app the person approved", () => {
		expect(signedOutLine([], "confirmed")).toBe(
			"You're signed out of Chopin everywhere.",
		);
		expect(signedOutLine(["atomic"], "confirmed")).toBe(
			"You're signed out of Chopin everywhere, and atomic, which you approved, is disconnected. To use it again, connect it again from the app.",
		);
		expect(signedOutLine(["atomic", "VS Code"], "confirmed")).toBe(
			"You're signed out of Chopin everywhere, and the 2 apps you approved are disconnected: atomic and VS Code. To use one again, connect it again from the app.",
		);
	});

	test("says Chopin couldn't confirm it, and how to be sure, when it couldn't", () => {
		expect(signedOutLine(["atomic"], "unconfirmed")).toBe(
			"You're signed out of Chopin in this browser, but Chopin couldn't confirm that you're signed out everywhere. To be sure, sign in, then choose Sign out everywhere again.",
		);
	});
});

describe("signing out everywhere, as the sign-in page reads it", () => {
	let originalFetch = globalThis.fetch;
	afterEach(() => {
		globalThis.fetch = originalFetch;
		forgetSignedOutApps();
	});
	/** Chopin listing Atomic, approved in another browser, and VS Code, approved in this one. */
	function listing() {
		globalThis.fetch = Object.assign(async (input: string | URL | Request) => {
			expect(String(input)).toBe("/api/oauth/grants");
			return Response.json({
				grants: [ATOMIC, { ...ATOMIC, id: "grant-2", name: "VS Code", thisSession: true }],
			});
		}, { preconnect: originalFetch.preconnect }) as typeof fetch;
	}
	let unconfirmed =
		"You're signed out of Chopin in this browser, but Chopin couldn't confirm that you're signed out everywhere. To be sure, sign in, then choose Sign out everywhere again.";

	test("says nothing ended everywhere for a reload that comes before a server answered", async () => {
		listing();
		await beforeSignOut(true);
		expect(signedOutEverywhere()).toBe("asked");
		expect(signedOutLine(signedOutApps(), signedOutEverywhere())).toBe(unconfirmed);
	});

	test("says every sign-in ended, naming every app, only once a server signed out", async () => {
		listing();
		await beforeSignOut(true);
		settleSignOutEverywhere("signed-out");
		expect(signedOutLine(signedOutApps(), signedOutEverywhere())).toBe(
			"You're signed out of Chopin everywhere, and the 2 apps you approved are disconnected: Atomic and VS Code. To use one again, connect it again from the app.",
		);
	});

	test("says it couldn't confirm when the sign-out ended unconfirmed, and names no app", async () => {
		listing();
		await beforeSignOut(true);
		settleSignOutEverywhere("unconfirmed");
		expect(signedOutLine(signedOutApps(), signedOutEverywhere())).toBe(unconfirmed);
	});

	test("a later sign-out of one browser keeps nothing of an earlier sign-out everywhere", async () => {
		listing();
		await beforeSignOut(true);
		await beforeSignOut();
		expect(signedOutEverywhere()).toBeUndefined();
		expect(signedOutApps()).toEqual(["VS Code"]);
	});
});

describe("what a sign-out kept for the sign-in page", () => {
	const KEY = "chopin:apps-disconnected-at-sign-out";
	const AT = Date.parse("2026-09-03T12:00:00.000Z");

	test("is read for two minutes after the sign-out kept it, and forgotten on request", () => {
		safeSessionStorage.setItem(KEY, JSON.stringify({ names: ["atomic"], at: AT }));
		expect(signedOutApps(AT + 60_000)).toEqual(["atomic"]);
		expect(signedOutApps(AT + 3 * 60_000)).toEqual([]);
		expect(signedOutApps(AT - 1)).toEqual([]);
		forgetSignedOutApps();
		expect(signedOutApps(AT)).toEqual([]);
	});

	test("keeps whether it was everywhere, and how a server answered", () => {
		safeSessionStorage.setItem(
			KEY,
			JSON.stringify({ names: ["atomic"], at: AT, everywhere: "confirmed" }),
		);
		expect(signedOutEverywhere(AT + 60_000)).toBe("confirmed");
		expect(signedOutEverywhere(AT + 3 * 60_000)).toBeUndefined();
		settleSignOutEverywhere("unconfirmed");
		expect(signedOutEverywhere()).toBe("unconfirmed");
		expect(signedOutApps()).toEqual([]);
		safeSessionStorage.setItem(KEY, JSON.stringify({ names: [], at: AT, everywhere: "maybe" }));
		expect(signedOutEverywhere(AT)).toBeUndefined();
		forgetSignedOutApps();
	});

	test("is nothing when what was kept can't be read", () => {
		for (let kept of ["not json", '["atomic"]', JSON.stringify({ names: ["atomic"] })]) {
			safeSessionStorage.setItem(KEY, kept);
			expect(signedOutApps(AT)).toEqual([]);
		}
		forgetSignedOutApps();
	});
});
