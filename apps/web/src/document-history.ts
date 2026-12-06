import { personName, PLANNER_NAME, rememberAvatars } from "@chopin/editor/people";

import { response } from "./api";

export type VersionAuthor = { login: string; avatarUrl?: string };

/**
 * One editing session: who made it (absent for Chopin) and when it began and last changed. A
 * burst of people editing together is one session, `author` the first of them.
 */
export type DocumentVersionSummary = {
	id: string;
	revision: number;
	startedAt: string;
	updatedAt: string;
	author?: VersionAuthor;
	/** Everyone whose edits it holds, in the order of their first edit; empty for Chopin's. */
	authors?: VersionAuthor[];
	/** One line on what the session did, once written. */
	summary?: string;
};

export type DocumentHistory = {
	created: { at: string; author?: VersionAuthor };
	versions: DocumentVersionSummary[];
};

export type DocumentVersionSource = {
	id: string;
	revision: number;
	updatedAt: string;
	source: string;
};

export async function documentHistory(
	channelId: string,
	signal?: AbortSignal,
): Promise<DocumentHistory> {
	let history = await response<DocumentHistory>(
		`/api/channels/${encodeURIComponent(channelId)}/versions`,
		{ signal },
	);
	// Each author arrives with the picture the server stored for them; every face for them uses it.
	rememberAvatars(
		[history.created.author, ...history.versions.flatMap(versionAuthors)]
			.flatMap(author => author ? [{ login: author.login, avatarUrl: author.avatarUrl }] : []),
	);
	return history;
}

/** Who made a session or the document, as a row names them: "You", "Mona", or the Planner. */
export function who(author: VersionAuthor | undefined, self: string): string {
	if (!author) return PLANNER_NAME;
	return author.login === self ? "You" : personName(author.login);
}

/** A session's people, as a row names them: "You and Mona", "Mona, Lin and 2 others". */
export function whoAll(authors: VersionAuthor[], self: string): string {
	let names = authors.map((author, index) =>
		author.login === self ? (index === 0 ? "You" : "you") : personName(author.login)
	);
	if (names.length < 2) return who(authors[0], self);
	if (names.length === 2) return `${names[0]} and ${names[1]}`;
	let others = names.length - 2;
	return `${names[0]}, ${names[1]} and ${others === 1 ? "1 other" : `${others} others`}`;
}

/** Whose edits an earlier session on show holds, as its bar names them: "Edits by you and Mona". */
export function editsBy(version: DocumentVersionSummary, self: string): string {
	let authors = versionAuthors(version);
	if (authors.length > 1) return `Edits by ${whoAll(authors, self).replace(/^You\b/, "you")}`;
	return authors[0]?.login === self ? "Your edits" : `${who(authors[0], self)}’s edits`;
}

/** Everyone whose edits a session holds, first editor first; none for Chopin's own. */
export function versionAuthors(version: DocumentVersionSummary): VersionAuthor[] {
	return version.authors?.length ? version.authors : version.author ? [version.author] : [];
}

export function documentVersion(
	channelId: string,
	versionId: string,
	signal?: AbortSignal,
): Promise<DocumentVersionSource> {
	return response(
		`/api/channels/${encodeURIComponent(channelId)}/versions/${encodeURIComponent(versionId)}`,
		{ signal },
	);
}

/** The newest sessions History asks summaries for, matching the server's bound. */
export const SUMMARIZED_SESSIONS = 20;

/**
 * Asks for summaries of the newest sessions that have none. "pending" means they are being
 * written; "unavailable" that nobody can write them now, with the reason `no-ai-account` where they
 * would be written on the asker's AI accounts and they have none; "complete" that none were missing.
 */
export function requestHistorySummaries(
	channelId: string,
	signal?: AbortSignal,
): Promise<{ state: "pending" | "unavailable" | "complete"; reason?: "no-ai-account" }> {
	return response(`/api/channels/${encodeURIComponent(channelId)}/version-summaries`, {
		method: "POST",
		signal,
	});
}

/** Whether any of the newest sessions still lacks a summary. */
export function missingSummaries(history: DocumentHistory): boolean {
	return history.versions.slice(0, SUMMARIZED_SESSIONS).some(version => !version.summary);
}

/** Restores an earlier session's prose as a new edit; decisions stay as they are now. */
export function restoreDocumentVersion(
	channelId: string,
	versionId: string,
): Promise<{ revision: number }> {
	return response(
		`/api/channels/${encodeURIComponent(channelId)}/versions/${
			encodeURIComponent(versionId)
		}/restore`,
		{ method: "POST" },
	);
}

export type HistoryEntry =
	| { kind: "edits"; at: string; version: DocumentVersionSummary; current: boolean }
	| { kind: "created"; at: string; author?: VersionAuthor };

/** Sessions newest first, each its own row, with the document's creation closing the list. */
export function historyEntries(history: DocumentHistory): HistoryEntry[] {
	let entries: HistoryEntry[] = history.versions.map((version, index) => ({
		kind: "edits",
		at: version.updatedAt,
		version,
		current: index === 0,
	}));
	entries.push({
		kind: "created",
		at: history.created.at,
		...(history.created.author ? { author: history.created.author } : {}),
	});
	return entries;
}

/** How long ago, as tersely as a row's end can hold: now, 2m, 3h, 4d, 2w, then the date. */
export function historyAge(value: string, now: Date, locale?: string): string {
	let date = new Date(value);
	let minutes = Math.floor((now.getTime() - date.getTime()) / 60_000);
	if (minutes < 1) return "now";
	if (minutes < 60) return `${minutes}m`;
	let hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h`;
	let days = Math.floor(hours / 24);
	if (days < 7) return `${days}d`;
	let weeks = Math.floor(days / 7);
	if (weeks < 9) return `${weeks}w`;
	return historyDate(date, now, locale);
}

function historyDate(date: Date, now: Date, locale?: string): string {
	return date.toLocaleDateString(locale, {
		month: "short",
		day: "numeric",
		...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
	});
}

/** The exact moment, for a tooltip or the version bar: "Oct 11 at 11:17 AM". */
export function historyExact(value: string, now: Date, locale?: string): string {
	let date = new Date(value);
	let time = date.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
	return `${historyDate(date, now, locale)} at ${time}`;
}

/**
 * Elapsed time as space before a row, in spacing units: minutes apart sit tight, weeks apart
 * breathe, up to a cap. Logarithmic, so a long gap never opens a hole in the list.
 */
export function historyGap(newer: string, older: string): number {
	let hours = Math.max(0, (new Date(newer).getTime() - new Date(older).getTime()) / 3_600_000);
	return Math.min(5, Math.round(Math.log2(hours + 1) * 0.5 * 4) / 4);
}
