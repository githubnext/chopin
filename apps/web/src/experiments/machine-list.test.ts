import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
	groupMachines,
	GUESTS_UPDATE,
	MachineDetail,
	machineMatches,
	machineState,
	platformName,
	poolWords,
	statusWords,
	workWords,
	YourMachines,
} from "./machine-list";

import type { Machine } from "../machine-summary";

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

test("a machine whose chopin is too old to take the team's work tells its owner to update it", () => {
	let older = { ...base, connected: true, version: "0.1.5", guestsUpdate: true };
	expect(row(table([older]), "build-box").replaceAll("&#x27;", "'")).toContain(GUESTS_UPDATE);
	expect(actions(detail("m1", [older]))).toContain("Copy update command");
	// A current one says nothing of it.
	expect(table([{ ...older, guestsUpdate: false }]).replaceAll("&#x27;", "'"))
		.not.toContain(GUESTS_UPDATE);
});

function table(own: Machine[] | undefined) {
	return renderToStaticMarkup(
		createElement(YourMachines, {
			owner: { login: "ada" },
			machines: { machines: own, error: "", recommended: null } as never,
		}),
	);
}

/** The table's rows with `name` in them, as markup. */
function row(markup: string, name: string) {
	return markup.split("<tr").find(value => value.includes(`>${name}<`)) ?? "";
}

test("the person's machines are one table, under Local and Cloud, newest first in each, and counted", () => {
	let own = (id: string, label: string, createdAt: number, service = false): Machine => ({
		...base,
		id,
		label,
		createdAt,
		service,
	});
	let markup = table([
		own("m1", "oldest", NOW - 9_000_000),
		own("m2", "newest", NOW),
		own("m3", "owncloud", NOW - 6_000_000, true),
		own("m4", "newcloud", NOW - 100, true),
	]);
	expect(markup).toContain("4 machines");
	expect(markup.match(/<table/g)).toHaveLength(1);
	for (let column of ["Machine", "Owner", "Host", "Version", "Agent", "Last seen"]) {
		expect(markup).toContain(`>${column}<`);
	}
	// Nothing about sharing: every machine takes work from the one line.
	expect(markup).not.toContain(">Shared<");
	expect(markup).not.toContain('role="switch"');
	let names = ["newest", "oldest", "newcloud", "owncloud"];
	expect(names.toSorted((a, b) => markup.indexOf(`>${a}<`) - markup.indexOf(`>${b}<`))).toEqual(
		names,
	);
	expect(markup.indexOf(">oldest<")).toBeLessThan(markup.indexOf(">Cloud<"));
	expect(row(markup, "newest")).toContain("ada");
});

test("one machine reads as one, and none is nothing", () => {
	expect(table([base])).toContain("1 machine<");
	expect(table([])).toBe("");
});

test("each row opens its machine's page, with no star, switch or actions menu", () => {
	let markup = table([{ ...base, label: "laptop" }]);
	expect(markup).not.toContain("Actions for");
	expect(markup).not.toContain("favorite");
	let ownRow = row(markup, "laptop");
	expect(ownRow).toContain(
		'<a class="machines-name machines-name-link" href="/machines?machine=m1"',
	);
	// One link per row, and a chevron that ends it, hidden from a screen reader.
	expect(ownRow.match(/<a /g)).toHaveLength(1);
	expect(ownRow).toContain('machines-chevron-column" data-slot="table-cell" aria-hidden="true">');
});

/** A machine's page as `id` opens it, with chopin `recommended` for its machines. */
function detail(id: string, own: Machine[], recommended = "0.1.5") {
	return renderToStaticMarkup(
		createElement(MachineDetail, {
			id,
			owner: { login: "ada" },
			machines: { machines: own, error: "", recommended } as never,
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
		"2 of 3 machines connected. They take work from the line, as every machine does.",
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
			// Someone else's, in a repository the owner can no longer push to: not named.
			kind: "investigation",
			id: "i1",
			login: "bo",
		}],
	};
	let markup = detail("m1", [busy]);
	expect(markup).toContain('<a href="/octo/score/faster-startup">Faster startup</a>');
	expect(markup).toContain("Build for ana");
	expect(markup).toContain("A teammate&#x27;s document");
	expect(markup).toContain("Investigation for bo");
	// Nothing runs: no Running fact.
	expect(detail("m1", [{ ...base, work: [] }])).not.toContain("Running");
});

test("a machine's page offers each action its row's menu did, in every state, beside its name and settings", () => {
	// Up to date and paired: Disconnect.
	let current = { ...base, version: "0.1.5" };
	expect(actions(detail("m1", [current]))).toEqual(["Disconnect machine…"]);
	// Behind the release Chopin recommends and needing pairing again: the commands that put it right.
	let behind = detail("m1", [{ ...base, version: "0.1.3", reauthorize: true }]);
	expect(actions(behind)).toEqual([
		"Copy update command",
		"Copy pair command",
		"Disconnect machine…",
	]);
	expect(behind).toContain(">chopin update</code>");
	expect(behind).toContain(">chopin pair --label build-box</code>");
	// Its name is changed on the page, not in a dialog or a menu.
	expect(behind).toContain(">Settings</h2>");
	expect(behind).not.toContain("Edit machine name");
});

test("a machine's sessions database is said only where it couldn't be set up, in its row and on its page", () => {
	let reason = "a machine could still connect to the database template1";
	let failed = { ...base, store: { state: "failed" as const, reason } };
	let said = `Sessions database couldn&#x27;t be set up: ${reason}`;
	expect(row(table([failed]), "build-box")).toContain(said);
	expect(detail("m1", [failed])).toContain(said);
	let ready = { ...base, store: { state: "ready" as const } };
	expect(row(table([ready]), "build-box")).not.toContain("Sessions database");
	expect(detail("m1", [ready])).not.toContain("Sessions database");
});

test("a machine's page lists its facts, never its sandbox, sessions database or how it runs", () => {
	let page = detail("m1", [{
		...base,
		connected: true,
		version: "0.1.5",
		service: true,
		autoRun: true,
		sandbox: { engine: "nvx", hypervisor: "kvm" },
		store: { state: "ready" },
	}]);
	let names = [...page.matchAll(/<dt>(.*?)<\/dt>/g)].map(([, name]) => name);
	expect(names).toEqual(["Status", "Owner", "Version"]);
	for (let gone of ["Sandbox", "Sessions database", "Runs", "stays connected", "microVM"]) {
		expect(page).not.toContain(gone);
	}
});

test("a machine that can't run agents in microVMs says so with the fix, connected or not", () => {
	let unable = {
		...base,
		sandbox: { engine: "none" as const, reason: "KVM isn't available", fix: "sudo modprobe kvm" },
	};
	for (let connected of [false, true]) {
		expect(statusWords({ ...unable, connected }, NOW)).toBe("Can't run work");
		let page = detail("m1", [{ ...unable, connected }]);
		expect(page).toContain("KVM isn&#x27;t available");
		expect(page).toContain("<code>sudo modprobe kvm</code>");
	}
});
