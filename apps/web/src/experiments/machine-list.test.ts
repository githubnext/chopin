import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
	finishingWords,
	groupMachines,
	GUESTS_UPDATE,
	MachineDetail,
	machineMatches,
	machineState,
	platformName,
	poolWords,
	SHARE_DETAIL,
	statusWords,
	storeWords,
	workWords,
	YourMachines,
} from "./machine-list";

import type { Machine, TeammateMachine } from "../machine-summary";

const NOW = Date.UTC(2026, 9, 14, 12);
const base: Machine = {
	id: "m1",
	label: "build-box",
	autoRun: false,
	createdAt: NOW - 86_400_000,
	lastSeenAt: NOW - 3 * 3_600_000,
	connected: false,
	reauthorize: false,
	version: null,
	hostname: null,
	platform: null,
	agent: null,
	sandbox: null,
	service: false,
	planner: false,
	favorite: false,
	shared: false,
};

test("a machine's state and its words: connected, last seen, or needing to reconnect", () => {
	expect(machineState({ ...base, connected: true })).toBe("connected");
	expect(statusWords({ ...base, connected: true }, NOW)).toBe("Connected");
	expect(machineState(base)).toBe("offline");
	expect(statusWords(base, NOW)).toBe("Last seen 3h ago");
	expect(machineState({ ...base, connected: true, reauthorize: true })).toBe("reauthorize");
	expect(statusWords({ ...base, reauthorize: true }, NOW)).toBe("Needs reconnecting");
});

test("platforms read as people name them", () => {
	expect(platformName({ os: "linux", arch: "x64" })).toBe("Linux x64");
	expect(platformName({ os: "darwin", arch: "arm64" })).toBe("macOS arm64");
	expect(platformName({ os: "win32", arch: "x64" })).toBe("Windows x64");
	expect(platformName(null)).toBeUndefined();
});

test("search finds a machine by name, owner, host, version, agent or system", () => {
	let machine: Machine = {
		...base,
		version: "0.0.5",
		hostname: "build-box.local",
		platform: { os: "darwin", arch: "arm64" },
		agent: { name: "GitHub Copilot CLI", version: "1.0.97" },
	};
	for (let query of ["BUILD", "ada", "0.0.5", ".local", "copilot", "macos", ""]) {
		expect(machineMatches(machine, query, "ada"), query).toBe(true);
	}
	expect(machineMatches(machine, "windows", "ada")).toBe(false);
	expect(machineMatches(machine, "nobody", "ada")).toBe(false);
	// The owner is their login, with no suffix.
	expect(machineMatches(machine, "@github", "ada")).toBe(false);
});

test("search never matches a repository a machine has a checkout of; machines serve them all", () => {
	let listed = { ...base, repositories: ["octo-org/score", "octo-org/site"] } as Machine;
	for (let query of ["site", "octo-org/score", "score"]) {
		expect(machineMatches(listed, query, "ada"), query).toBe(false);
	}
});

test("machines group by kind, Local then Cloud, leaving out an empty group", () => {
	let laptop = { ...base, id: "a", label: "laptop" };
	let box = { ...base, id: "b", label: "box", service: true };
	let mini = { ...base, id: "c", label: "mini" };
	expect(
		groupMachines([box, laptop, mini]).map(group => [group.kind, group.machines.map(m => m.id)]),
	)
		.toEqual([["local", ["a", "c"]], ["cloud", ["b"]]]);
	expect(groupMachines([box]).map(group => group.kind)).toEqual(["cloud"]);
	expect(groupMachines([])).toEqual([]);
});

test("a shared machine whose chopin can't run teammates' work apart tells its owner to update it", () => {
	let older = { ...base, connected: true, version: "0.1.5", shared: true, guestsUpdate: true };
	let page = detail("m1", [older], []);
	expect(page.replaceAll("&#x27;", "'")).toContain(GUESTS_UPDATE);
	expect(actions(page)).toContain("Copy update command");
	// A current one says nothing of it.
	expect(detail("m1", [{ ...older, guestsUpdate: false }], []).replaceAll("&#x27;", "'"))
		.not.toContain(GUESTS_UPDATE);
});

test("a machine that stopped being shared says how many teammate documents it is finishing", () => {
	expect(finishingWords({})).toBeUndefined();
	expect(finishingWords({ finishing: 0 })).toBeUndefined();
	expect(finishingWords({ finishing: 1 })).toBe("Finishing 1 teammate document");
	expect(finishingWords({ finishing: 2 })).toBe("Finishing 2 teammate documents");
});

test("sharing a machine says teammates' replies, builds and runs happen on it as whoever asked, never as its owner", () => {
	for (
		let consent of [
			"replies, builds and runs",
			"as the teammate who asked",
			"never yours",
			"stay yours",
		]
	) {
		expect(SHARE_DETAIL).toContain(consent);
	}
	expect(SHARE_DETAIL).not.toContain("as you,");
	expect(SHARE_DETAIL).not.toContain("No one else's builds");
});

const theirs: TeammateMachine = {
	id: "t1",
	label: "rack",
	teammate: true,
	owner: { login: "rival", avatarUrl: "https://example.test/rival.png" },
	repositories: ["octo-org/score", "octo-org/site"],
	connected: true,
	createdAt: NOW - 3_600_000,
	lastSeenAt: NOW,
	version: "0.1.5",
	service: true,
	favorite: false,
};

function table(own: Machine[] | undefined, teammates: TeammateMachine[] | undefined) {
	return renderToStaticMarkup(
		createElement(YourMachines, {
			owner: { login: "ada" },
			machines: { machines: own, teammates, error: "", recommended: null } as never,
		}),
	);
}

/** The table's rows with `name` in them, as markup. */
function row(markup: string, name: string) {
	return markup.split("<tr").find(value => value.includes(`>${name}<`)) ?? "";
}

test("teammates' machines are in the one table with the person's own, under Local and Cloud, and counted", () => {
	let markup = table([{ ...base, label: "laptop" }, { ...base, id: "m2", label: "box" }], [theirs]);
	expect(markup).not.toContain("Shared with you");
	expect(markup).toContain("3 machines");
	expect(markup.match(/<table/g)).toHaveLength(1);
	// Local holds the person's own, Cloud the teammate's server, as one table with the same columns.
	expect(markup).toContain(">Local<");
	expect(markup).toContain(">Cloud<");
	for (let column of ["Machine", "Owner", "Host", "Version", "Agent", "Shared", "Last seen"]) {
		expect(markup).toContain(`>${column}<`);
	}
	expect(markup.indexOf(">laptop<")).toBeLessThan(markup.indexOf(">rack<"));
	// A teammate's row fills what the API gives it: name, owner, release and state.
	let theirRow = row(markup, "rack");
	expect(theirRow).toContain("rival");
	expect(theirRow).toContain("chopin 0.1.5");
	expect(theirRow).toContain("Connected");
	// The person's own row says it is theirs.
	expect(row(markup, "laptop")).toContain("ada");
});

test("a teammate's machine is in the table where its age puts it among the person's own, in Local and Cloud", () => {
	let own = (id: string, label: string, createdAt: number, service = false): Machine => ({
		...base,
		id,
		label,
		createdAt,
		service,
	});
	let shared = (id: string, label: string, createdAt: number, service: boolean) => ({
		...theirs,
		id,
		label,
		createdAt,
		service,
	});
	let markup = table(
		[
			own("m1", "oldest", NOW - 9_000_000),
			own("m2", "newest", NOW),
			own("m3", "owncloud", NOW - 6_000_000, true),
		],
		[
			shared("t1", "middle", NOW - 5_000_000, false),
			shared("t2", "oldcloud", NOW - 8_000_000, true),
			shared("t3", "newcloud", NOW - 100, true),
		],
	);
	// Each group is newest first whoever owns the machine, so no group of the person's own comes first.
	let names = ["newest", "middle", "oldest", "newcloud", "owncloud", "oldcloud"];
	expect(names.toSorted((a, b) => markup.indexOf(`>${a}<`) - markup.indexOf(`>${b}<`))).toEqual(
		names,
	);
	expect(markup.indexOf(">oldest<")).toBeLessThan(markup.indexOf(">Cloud<"));
	expect(markup.indexOf(">Cloud<")).toBeLessThan(markup.indexOf(">newcloud<"));
});

test("the count counts a teammate's machine alone, and one machine reads as one", () => {
	expect(table([], [theirs])).toContain("1 machine<");
	expect(table([base], [])).toContain("1 machine<");
	expect(table([], [])).toBe("");
});

test("a teammate's row shows its Shared switch on and out of reach, and opens its page as the person's own do", () => {
	let markup = table([{ ...base, shared: false, label: "laptop" }], [theirs]);
	let theirRow = row(markup, "rack");
	let theirSwitch = theirRow.match(/<button[^>]*role="switch"[^>]*>/)?.[0] ?? "";
	expect(theirSwitch).toContain('aria-checked="true"');
	expect(theirSwitch).toContain("disabled");
	// Its update is the owner's to make. The star is the person's own.
	expect(theirRow).not.toContain("Update");
	expect(theirRow).toContain("Favorite rack");
	// No actions menu on any row: each name is the link to its machine's page, which reads a
	// teammate's and holds everything the owner changes on theirs.
	expect(markup).not.toContain("Actions for");
	expect(theirRow).toContain(
		'<a class="machines-name machines-name-link" href="/machines?machine=t1"',
	);
	let ownRow = row(markup, "laptop");
	expect(ownRow).toContain(
		'<a class="machines-name machines-name-link" href="/machines?machine=m1"',
	);
	// One link per row, and a chevron that ends it, hidden from a screen reader.
	expect(ownRow.match(/<a /g)).toHaveLength(1);
	expect(ownRow).toContain('machines-chevron-column" data-slot="table-cell" aria-hidden="true">');
	let ownSwitch = ownRow.match(/<button[^>]*role="switch"[^>]*>/)?.[0] ?? "";
	expect(ownSwitch).toContain('aria-checked="false"');
	expect(ownSwitch).not.toContain("disabled");
});

/** A machine's page as `id` opens it, with chopin `recommended` for its machines. */
function detail(id: string, own: Machine[], teammates: TeammateMachine[], recommended = "0.1.5") {
	return renderToStaticMarkup(
		createElement(MachineDetail, {
			id,
			owner: { login: "ada" },
			machines: { machines: own, teammates, error: "", recommended } as never,
		}),
	);
}

/** The labels of a page's actions, in order, as its rows say them. */
function actions(markup: string) {
	let list = markup.split('class="machines-detail-actions"')[1]?.split("</ul>")[0] ?? "";
	return [...list.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map(([, row]) =>
		row!.replace(/<code[^>]*>.*?<\/code>/g, "").replace(
			/<span class="machines-secondary">.*?<\/span>/g,
			"",
		)
			.replace(/<[^>]+>/g, "").replaceAll("&#x27;", "'").trim()
	);
}

test("the pool says how many of its machines are connected, and when it runs the person's work", () => {
	expect(poolWords({ machines: 3, connected: 2 })).toBe(
		"2 of 3 machines connected. Your work runs here when you have no machine of your own, or choose it.",
	);
	expect(poolWords({ machines: 1, connected: 0 })).toMatch(/^0 of 1 machine connected\./);
});

test("a machine's page lists what runs on it, whose it is, and where each waits in line", () => {
	expect(workWords({ kind: "build", login: "ana", waiting: 2 })).toBe("Build for ana, 2nd in line");
	expect(workWords({ kind: "investigation", login: "bo" })).toBe("Investigation for bo");
	expect(workWords({ kind: "planner", login: null })).toBe("Planner");
	let busy: Machine = {
		...base,
		connected: true,
		work: [{
			kind: "build",
			id: "b1",
			login: "ana",
			document: { id: "d1", title: "Faster startup", url: "/octo/score/faster-startup" },
		}, {
			// A teammate's, in a repository the owner can no longer push to: not named.
			kind: "investigation",
			id: "i1",
			login: "bo",
		}],
	};
	let markup = detail("m1", [busy], []);
	expect(markup).toContain('<a href="/octo/score/faster-startup">Faster startup</a>');
	expect(markup).toContain("Build for ana");
	expect(markup).toContain("A teammate&#x27;s document");
	expect(markup).toContain("Investigation for bo");
	// Nothing runs: no Running fact.
	expect(detail("m1", [{ ...base, work: [] }], [])).not.toContain("Running");
});

test("a machine's page offers each action its row's menu did, in every state, beside its name and settings", () => {
	// Up to date and paired: favorite, sharing and Disconnect.
	let current = { ...base, version: "0.1.5" };
	expect(actions(detail("m1", [current], []))).toEqual([
		"Set as favorite",
		"Share with teammates",
		"Disconnect machine…",
	]);
	// Behind the release Chopin recommends and needing pairing again: the commands that put it right.
	let behind = detail("m1", [{ ...base, version: "0.1.3", reauthorize: true, favorite: true }], []);
	expect(actions(behind)).toEqual([
		"Remove favorite",
		"Share with teammates",
		"Copy update command",
		"Copy pair command",
		"Disconnect machine…",
	]);
	expect(behind).toContain(">chopin update</code>");
	expect(behind).toContain(">chopin pair --label build-box</code>");
	// Its name is changed on the page, not in a dialog or a menu.
	expect(behind).toContain(">Settings</h2>");
	expect(behind).not.toContain("Edit machine name");
	// A teammate's page reads: only the person's own favorite.
	expect(actions(detail("t1", [], [theirs]))).toEqual(["Set as favorite"]);
});

test("a teammate's machine can be the favorite, and shows it", () => {
	let markup = table([base], [{ ...theirs, favorite: true }]);
	expect(row(markup, "rack")).toContain("Remove rack as favorite");
	expect(row(markup, "build-box")).toContain("Favorite build-box");
});

test("search finds a teammate's machine by its owner, and its name; it has no host or agent to match", () => {
	let box = { ...base, hostname: "ada-host" } as Machine;
	expect(machineMatches(theirs, "rival", "ada")).toBe(true);
	expect(machineMatches(theirs, "rack", "ada")).toBe(true);
	expect(machineMatches(theirs, "0.1.5", "ada")).toBe(true);
	// The person's own login is not its owner.
	expect(machineMatches(theirs, "ada", "ada")).toBe(false);
	expect(machineMatches(theirs, "ada-host", "ada")).toBe(false);
	expect(machineMatches(box, "ada-host", "ada")).toBe(true);
});

test("a teammate's machine is a Cloud machine here as it is in a document's menu, and groups with the person's", () => {
	expect(
		groupMachines([base, theirs, { ...base, id: "c", service: true }]).map(group => [
			group.kind,
			group.machines.map(value => value.id),
		]),
	).toEqual([["local", ["m1"]], ["cloud", ["t1", "c"]]]);
});

test("a machine's sessions database is named only where Chopin gives machines one", () => {
	expect(storeWords(undefined)).toBeUndefined();
	expect(storeWords(null)).toBeUndefined();
	expect(storeWords({ state: "ready" })).toBe("Ready");
	expect(storeWords({ state: "pending" })).toBe("Set up when it next connects");
	expect(storeWords({ state: "failed", reason: "the server refused (42501)" })).toBe(
		"Couldn't be set up: the server refused (42501)",
	);
	let failed = table([{
		...base,
		store: { state: "failed", reason: "a machine could still connect to the database template1" },
	}], []);
	expect(row(failed, "build-box")).toContain(
		"Sessions database couldn&#x27;t be set up: a machine could still connect to the database template1",
	);
	let ready = table([{ ...base, store: { state: "ready" } }], []);
	expect(row(ready, "build-box")).not.toContain("Sessions database");
});
