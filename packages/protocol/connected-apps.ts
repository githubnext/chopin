/**
 * The apps a person connected to Chopin with OAuth, as `GET /api/oauth/grants` lists them: what the
 * person approved and when, never a token or code.
 */

import { PLANNER_NAME } from "./planner-name";

/**
 * What each scope lets an app do, in the words the consent page and Connected apps both show, so a
 * person reads the same thing where they approve an app and where they review it.
 */
export const SCOPE_WORDS: Readonly<Record<string, string>> = {
	"documents:read": "Read your documents and their decisions",
	"documents:write": "Create and edit documents, answer decisions, and set what a document needs",
	"work:start": `Ask ${PLANNER_NAME} to work and start builds, on your AI accounts`,
	"planner:attach":
		"Attach as the Planner of documents in repositories you can write to, and run the Planner turns their members start",
};

/** One app that can act for the person at Chopin's MCP server, and what it may do there. */
export type ConnectedApp = {
	/** The grant's ID, which `DELETE /api/oauth/grants/:id` ends. */
	id: string;
	/** The name the app registered with, as the consent page showed it. */
	name: string;
	/**
	 * The host Chopin sent the approval back to, as `127.0.0.1:43123` or `vscode.dev`, or empty
	 * when Chopin can't tell.
	 */
	redirectHost: string;
	/** That host is a loopback address: the app runs on the computer that approved it. */
	loopback: boolean;
	/** The scopes the person approved, as `documents:read`. */
	scopes: string[];
	/** When the person approved it, as an ISO 8601 time. */
	approvedAt: string;
	/**
	 * When the app last redeemed its code or refreshed its access, as an ISO 8601 time. An app at work
	 * refreshes at least once an hour.
	 */
	lastUsedAt: string;
	/** The browser session asking approved it, so signing out of this browser disconnects it. */
	thisSession: boolean;
	/** The person has seen it, in the new-app notice or on Connected apps. */
	acknowledged: boolean;
};

export type ConnectedAppList = { grants: ConnectedApp[] };
