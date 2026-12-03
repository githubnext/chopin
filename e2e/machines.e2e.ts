import { MICROVMS } from "../apps/server/src/testing/microvms";
import { execFileSync, spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { AGENTS, findAgent } from "../packages/protocol/agents";
import {
	CONNECTOR_AGENT_HEADER,
	CONNECTOR_AGENT_VERSION_HEADER,
	CONNECTOR_HOST_HEADER,
	CONNECTOR_PLATFORM_HEADER,
	CONNECTOR_PROTOCOL_HEADER,
	CONNECTOR_SANDBOX_FIX_HEADER,
	CONNECTOR_SANDBOX_HEADER,
	CONNECTOR_SANDBOX_HYPERVISOR_HEADER,
	CONNECTOR_SANDBOX_REASON_HEADER,
	CONNECTOR_SERVICE_HEADER,
	CONNECTOR_VERSION_HEADER,
	resourcesHeaders,
} from "../packages/protocol/connector";
import { CONNECTOR_PROTOCOL } from "../apps/connector/src/version";
import { compiledChopin } from "../apps/connector/src/testing/binary";
import { assets, fakeRelease } from "../apps/connector/src/testing/release";
import { setupCommand } from "../apps/web/src/experiments/setup-commands";
import { authenticate, expect, test } from "./room";
import { RELEASE } from "./release";
import { ROOT } from "./servers";

import type { Locator, Page } from "@playwright/test";

const PHONE = { hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } };
/** Set to a directory to keep the screenshots a pull request shows. */
const SHOTS = process.env.CHOPIN_SHOTS;

async function shot(page: Page, name: string) {
	if (!SHOTS) return;
	await mkdir(SHOTS, { recursive: true });
	await new Promise(resolve => setTimeout(resolve, 400));
	await page.screenshot({ path: `${SHOTS}/${name}.png` });
}
/** The card of the size `name` in a row of a machine's sizes. */
function size(group: Locator, name: string) {
	return group.getByRole("radio", { name: new RegExp(`^${name} `) });
}

/** `shot` of one part of the page, whole: the page scrolls in its pane, so the window grows. */
async function shotOf(part: Locator, name: string) {
	if (!SHOTS) return;
	await mkdir(SHOTS, { recursive: true });
	let page = part.page();
	let viewport = page.viewportSize()!;
	await page.setViewportSize({ width: viewport.width, height: 2000 });
	await new Promise(resolve => setTimeout(resolve, 400));
	await part.screenshot({ path: `${SHOTS}/${name}.png` });
	await page.setViewportSize(viewport);
}
const RELEASES = "https://github.com/githubnext/chopin/releases/latest/download";
const KEY = /chopin_k_[A-Za-z0-9_-]{43}/;

/** Each test sets up machines for its own person, so their machine lists start empty. */
function person() {
	return `mia-${crypto.randomUUID().slice(0, 8)}`;
}

/**
 * Sign in as someone who shares machines, in a repository of their own: a machine shared with
 * teammates is listed to everyone who can push to a repository its owner can, so one shared in
 * octo-org/score would show up, for as long as it lasts, in other tests' machine lists and menus
 * on this server, whatever order and beside whichever tests these run.
 */
async function sharer(page: Page, baseURL: string) {
	let suffix = crypto.randomUUID().slice(0, 8);
	let login = `machine-sharer-${suffix}`;
	await authenticate(page, login, baseURL);
	await page.goto("/machines");
	return { login, repository: `octo-org/relay-${suffix}` };
}

function machinesEntry(page: Page, name: string) {
	return page.getByRole("complementary", { name: "Projects" })
		.getByRole("link", { name, exact: true });
}

/**
 * A machine to paste the setup command into: a checkout of `repository`, a home of its own,
 * the GitHub Copilot CLI (the fake ACP agent), and systemctl and loginctl that stand in for
 * systemd, whose `enable --now` starts the service's connect as systemd would. Its install.sh
 * downloads a compiled chopin from a local release.
 */
async function machine(repository = "octo-org/score") {
	let home = await mkdtemp(join(tmpdir(), "chopin-machines-home-"));
	let root = join(home, "score");
	let bin = join(home, "bin");
	await mkdir(root);
	await mkdir(bin);
	await mkdir(join(home, "build"));
	let git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "pipe" });
	git("init");
	git("config", "user.name", "Fixture");
	git("config", "user.email", "fixture@example.test");
	git("remote", "add", "origin", `https://github.com/${repository}.git`);
	await writeFile(join(root, "sample.txt"), "sample");
	git("add", ".");
	git("commit", "-m", "fixture");
	let shim = async (name: string, body: string) => {
		await writeFile(join(bin, name), `#!/bin/sh\n${body}\n`);
		await chmod(join(bin, name), 0o755);
	};
	let agent = join(ROOT, "apps/connector/src/testing/fake-agent.ts");
	await shim("copilot", `exec ${process.execPath} ${agent}`);
	await shim("loginctl", "echo yes");
	await shim(
		"systemctl",
		[
			`echo "systemctl $*" >> "$HOME/systemctl.log"`,
			'case "$*" in',
			"  *show*) echo Version=255 ;;",
			"  *is-active*) echo inactive; exit 3 ;;",
			`  *enable*) "$HOME/.local/bin/chopin" connect --service > "$HOME/service.log" 2>&1 &`,
			`    echo $! > "$HOME/service.pid" ;;`,
			"esac",
		].join("\n"),
	);
	let binary = await compiledChopin(join(home, "build"));
	if (!binary) throw new Error("The setup command test needs `bun build --compile`.");
	let { version } = await Bun.file(join(ROOT, "apps/connector/package.json")).json() as {
		version: string;
	};
	let release = fakeRelease({
		[version]: assets(basename(binary), await Bun.file(binary).bytes()),
		latest: {
			"install.sh": await Bun.file(join(ROOT, "apps/connector/install/install.sh")).text(),
		},
	});
	let origin = release.env.CHOPIN_RELEASE_BASE_URL;
	let output = "";
	return {
		home,
		output: () => output,
		/** Paste `command` into bash in the checkout, with the installer's URL on this machine. */
		run(command: string) {
			output = "";
			let child = spawn("bash", ["-c", command.replace(RELEASES, `${origin}/latest`)], {
				cwd: root,
				env: {
					HOME: home,
					PATH: `${bin}:/usr/bin:/bin`,
					CHOPIN_VERSION: version,
					CHOPIN_VERIFY_ATTESTATION: "0",
					...release.env,
				},
				stdio: ["ignore", "pipe", "pipe"],
			});
			child.stdout.on("data", chunk => output += String(chunk));
			child.stderr.on("data", chunk => output += String(chunk));
			return new Promise<number | null>(resolve => child.on("exit", resolve));
		},
		async stop() {
			let pid = Number(await readFile(join(home, "service.pid"), "utf8").catch(() => ""));
			if (pid) {
				try {
					process.kill(pid, "SIGKILL");
				} catch { /* Already gone. */ }
			}
			release[Symbol.dispose]();
			await rm(home, { recursive: true, force: true });
		},
	};
}

/** The menu Add machine opens, on the page header or the empty page's banner. */
async function addMachine(page: Page, kind: "Local" | "Cloud", banner = false) {
	let scope = banner
		? page.getByRole("region", { name: "Add your first machine", exact: true })
		: page.getByRole("main");
	await scope.getByRole("button", { name: "Add machine", exact: true }).first().click();
	let menu = page.getByRole("menu", { name: "Add machine", exact: true });
	await menu.getByRole("menuitem", { name: new RegExp(`^${kind}`) }).click();
}

/** Every request the page makes for a pairing key, to show none is made unasked. */
function keyRequests(page: Page) {
	let made: string[] = [];
	page.on("request", request => {
		if (new URL(request.url()).pathname === "/api/connector/pairing-keys") made.push(request.url());
	});
	return made;
}

const PAIRING_LINK = /http:\/\/[^\s]+\/machines\?pairing=[\w-]+/;

test("your computer: one copied command installs chopin, which pairs only a machine that can run its microVMs", async ({ baseURL, join: enter }) => {
	test.setTimeout(240_000);
	let handle = person();
	let page = await enter(handle);
	let minted = keyRequests(page);
	let entry = machinesEntry(page, "Machines, none connected");
	await entry.click();
	await expect(page).toHaveURL(/\/machines$/);
	await expect(entry).toHaveAttribute("aria-current", "page");
	await expect(page.getByRole("link", { name: "Learn more", exact: true }))
		.toHaveAttribute("href", /docs\/chopin-cli\.md$/);
	// With no machine yet, the page is its heading and a banner offering the same menu: no search,
	// count, table or footer until there is a machine.
	await expect(page.getByRole("region", { name: "Add your first machine", exact: true }))
		.toBeVisible();
	await expect(page.getByRole("searchbox", { name: "Search machines" })).toHaveCount(0);
	await expect(page.getByRole("table", { name: "Your machines" })).toHaveCount(0);
	await expect(page.getByText(/^0 machines$|Add more machines/)).toHaveCount(0);

	await addMachine(page, "Local", true);
	let dialog = page.getByRole("dialog", { name: "Add a local machine", exact: true });
	await expect(dialog).toContainText(`connect as @${handle}.`);
	let origin = new URL(baseURL!).origin;
	let command = () => dialog.locator(".machines-run pre code").innerText();
	await dialog.getByRole("button", { name: "Linux", exact: true }).click();
	let picker = dialog.getByRole("combobox", { name: "Coding agent", exact: true });
	await expect(picker).toHaveValue("copilot");
	// The built-in agents, Copilot CLI first.
	await expect(picker.locator("option")).toHaveText(["GitHub Copilot CLI", "Atomic"]);
	await expect.poll(command).toBe(setupCommand(origin, "sh", findAgent("copilot")));
	await dialog.getByRole("button", { name: "Windows", exact: true }).click();
	await expect.poll(command).toBe(setupCommand(origin, "powershell", findAgent("copilot")));
	await picker.selectOption({ label: "Atomic" });
	await expect.poll(command).toBe(setupCommand(origin, "powershell", findAgent("atomic")));
	await picker.selectOption({ label: "GitHub Copilot CLI" });
	await dialog.getByRole("button", { name: "macOS", exact: true }).click();
	await expect.poll(command).toBe(setupCommand(origin, "sh", findAgent("copilot")));

	// What the machine needs reads as one line: chopin installs the agent in its microVMs, and a
	// Mac can't run them.
	await expect(dialog.locator(".machines-needs")).toHaveText(
		"A Mac can't run Chopin's work: chopin runs each agent apart, which needs Linux on x86_64 "
			+ "with hardware virtualization, or Windows 11 26H2 or later.",
	);
	await dialog.getByRole("button", { name: "Windows", exact: true }).click();
	await expect(dialog.locator(".machines-needs")).toHaveText(
		"Needs Windows 11 26H2 or later: chopin runs GitHub Copilot CLI in a Windows session of its "
			+ "own and installs it there.",
	);
	await dialog.getByRole("button", { name: "Linux", exact: true }).click();
	await expect(dialog.locator(".machines-needs")).toHaveText(
		"Needs KVM, on x86_64: chopin runs GitHub Copilot CLI in a microVM of its own and installs "
			+ "it there.",
	);
	await expect(dialog.locator(".machines-needs pre")).toHaveCount(0);
	// The dialog ends at the command, as Tailscale's does: no wait for the machine.
	await expect(dialog.getByText("It prints a link; open it here and approve.")).toBeVisible();
	await expect(dialog.getByText(/Waiting/)).toHaveCount(0);

	// Pasted on a machine whose user can't use KVM, as a CI runner's can't: it installs chopin,
	// which says what the machine needs and pairs nothing. Pairing a machine that runs microVMs is
	// the connector's own tests' to show.
	test.skip(canUseKvm(), "This machine can run microVMs, which this test pastes the command on.");
	let laptop = await machine();
	try {
		let exited = laptop.run(await command());
		expect(await exited, laptop.output()).not.toBe(0);
		expect(laptop.output()).toContain(
			"This machine can't run Chopin's work: Chopin runs each agent apart, which needs Linux on x86_64",
		);
		expect(laptop.output()).not.toMatch(PAIRING_LINK);
		expect(minted).toEqual([]);
	} finally {
		await laptop.stop();
	}
});

/** Whether this process may open /dev/kvm, as a chopin it starts would. */
function canUseKvm() {
	try {
		accessSync("/dev/kvm", constants.R_OK | constants.W_OK);
		return true;
	} catch {
		return false;
	}
}

test("server or VM: a generated script with its single-use key, which pairs only a machine that can run microVMs", async ({ baseURL, page }) => {
	test.setTimeout(240_000);
	let { repository } = await sharer(page, baseURL!);
	let minted = keyRequests(page);
	await page.goto("/machines");
	await addMachine(page, "Cloud");
	await expect(page).toHaveURL(/\/machines\?server$/);
	await expect(page.getByRole("heading", { level: 1 })).toHaveText("Add a cloud machine");
	await expect(page.getByText("Choose its settings, then copy the install script to the server."))
		.toBeVisible();
	// Opening the page makes no key; Generate does.
	expect(minted).toEqual([]);
	let background = page.getByRole("switch", { name: "Stay connected", exact: true });
	let automatic = page.getByRole("switch", {
		name: "Build and prototype automatically",
		exact: true,
	});
	await expect(background).toHaveAttribute("aria-checked", "true");
	await expect(automatic).toHaveAttribute("aria-checked", "false");
	await automatic.click();
	await expect(automatic).toHaveAttribute("aria-checked", "true");
	// Running teammates' work is off until asked for, and the key carries it to the machine.
	let teammates = page.getByRole("switch", { name: "Run teammates' work", exact: true });
	await expect(teammates).toHaveAttribute("aria-checked", "false");
	await teammates.click();
	await expect(teammates).toHaveAttribute("aria-checked", "true");
	await shot(page, "add-server-settings");
	// The machine's name is optional; the field says the hostname stands in without one.
	let name = page.getByRole("textbox", { name: "Machine name", exact: true });
	await expect(name).toHaveValue("");
	await expect(name).toHaveAttribute("placeholder", "hostname");
	await name.fill("ci-runner");
	await page.getByRole("button", { name: "Linux", exact: true }).click();

	// GitHub authorizes the next machine and comes straight back, and the page makes the key.
	await page.getByRole("button", { name: "Generate install script", exact: true }).click();
	let copy = page.getByRole("button", { name: "Copy install script", exact: true });
	await expect(copy).toBeVisible({ timeout: 30_000 });
	await expect(page).toHaveURL(/\/machines\?server$/);
	await expect(automatic).toHaveAttribute("aria-checked", "true");
	await expect(page.getByText(/^Works once and expires in 10 min$/)).toBeVisible();
	let shown = async () => {
		let text = await page.locator(".machines-run pre code").innerText();
		return { text, key: text.match(KEY)?.[0] };
	};
	let first = (await shown()).key;
	expect(first).toBeTruthy();
	await page.getByRole("button", { name: "Re-generate install script", exact: true }).click();
	await expect.poll(async () => (await shown()).key).not.toBe(first);
	let { text: command, key } = await shown();
	let origin = new URL(baseURL!).origin;
	expect(command).toBe(
		setupCommand(origin, "sh", findAgent("copilot"), { key: key!, name: "ci-runner" }),
	);
	expect(command).toContain(" connect --name ci-runner --install-service ");
	await page.getByRole("button", { name: "Windows", exact: true }).click();
	await expect.poll(async () => (await shown()).text)
		.toBe(
			setupCommand(origin, "powershell", findAgent("copilot"), { key: key!, name: "ci-runner" }),
		);
	await page.getByRole("button", { name: "Linux", exact: true }).click();
	// The key stays out of the address and the browser's storage.
	expect(page.url()).not.toContain(key!);
	let stored = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));
	expect(stored).not.toContain(key!);
	// The page ends at the command, as Tailscale's does: no wait for the machine.
	await expect(page.getByText(/Waiting/)).toHaveCount(0);

	// Pasted on a machine whose user can't use KVM, as a CI runner's can't: chopin installs, says
	// what the machine needs, and spends no key. Pairing one that runs microVMs is the connector's
	// own tests' to show.
	test.skip(canUseKvm(), "This machine can run microVMs, which this test pastes the script on.");
	let server = await machine(repository);
	try {
		expect(await server.run(command), server.output()).not.toBe(0);
		expect(server.output()).not.toContain(key!);
		expect(server.output()).toContain(
			"This machine can't run Chopin's work: Chopin runs each agent apart, which needs Linux on x86_64",
		);
		expect(
			await page.evaluate(async () =>
				(await (await fetch("/api/connector/machines")).json()).machines
			),
		).toEqual([]);
	} finally {
		await server.stop();
	}
});

test("a phone wraps every command in view", async ({ join: enter }) => {
	let page = await enter(person(), PHONE);
	await page.goto("/machines");
	await addMachine(page, "Local", true);
	let dialog = page.getByRole("dialog", { name: "Add a local machine", exact: true });
	await expect(dialog.getByRole("button", { name: "Copy setup command", exact: true }))
		.toBeVisible();

	// No command scrolls sideways; each wraps inside its well and still reads as what Copy takes.
	for (let system of ["Linux", "Windows"]) {
		await dialog.getByRole("button", { name: system, exact: true }).click();
		for (let { id } of AGENTS) {
			await dialog.getByRole("combobox", { name: "Coding agent", exact: true }).selectOption(id);
			for (let well of await dialog.locator(".machines-command pre").all()) {
				expect(await well.evaluate(pre => pre.scrollWidth - pre.clientWidth)).toBe(0);
			}
		}
	}
	await dialog.getByRole("button", { name: "Close", exact: true }).click();
	await expect(dialog).toHaveCount(0);
});

const CONNECTOR = {
	[CONNECTOR_PROTOCOL_HEADER]: String(CONNECTOR_PROTOCOL),
	...MICROVMS,
	[CONNECTOR_VERSION_HEADER]: RELEASE,
};

/**
 * Pair a machine for the person signed in on `page` with a key, as Add a server's script would,
 * and, given `about`, connect a checkout with what its connector says about it.
 */
async function pairedMachine(
	page: Page,
	label: string,
	about?: Record<string, string>,
	repository = "octo-org/score",
) {
	let origin = new URL(page.url()).origin;
	await page.goto("/auth/github/connector?key");
	await expect(page).toHaveURL(/\/machines\?server$/);
	let minted = await (await page.request.post("/api/connector/pairing-keys", {
		data: {},
		headers: { origin },
	})).json() as { key: string };
	let checkout = { repository, commit: "a".repeat(40), label };
	// As a machine would: no browser cookies, so no browser origin either.
	let post = (path: string, body: unknown, headers: Record<string, string>) =>
		fetch(new URL(path, origin), {
			method: "POST",
			headers: { "content-type": "application/json", ...CONNECTOR, ...headers },
			body: JSON.stringify(body),
		});
	let paired = await (await post("/api/connector/pairings", { ...checkout, key: minted.key }, {}))
		.json() as { token: string };
	if (about) {
		let opened = await post("/api/connector/connections", checkout, {
			...about,
			authorization: `Bearer ${paired.token}`,
		});
		expect(opened.status, await opened.text()).toBe(200);
	}
	/** Connect again, as its connector would, with `headers`; Chopin's answer. */
	return (headers: Record<string, string>) =>
		post("/api/connector/connections", checkout, {
			...headers,
			authorization: `Bearer ${paired.token}`,
		});
}

/** Three machines: a Linux server running as the service, a Windows PC, and one never connected. */
async function threeMachines(page: Page, repository?: string) {
	await pairedMachine(page, "build-box", {
		[CONNECTOR_HOST_HEADER]: "build-box.internal",
		[CONNECTOR_PLATFORM_HEADER]: "linux x64",
		[CONNECTOR_SERVICE_HEADER]: "1",
		[CONNECTOR_AGENT_HEADER]: "GitHub Copilot CLI",
		[CONNECTOR_AGENT_VERSION_HEADER]: "1.0.97",
	}, repository);
	await pairedMachine(page, "studio", {
		[CONNECTOR_HOST_HEADER]: "studio.local",
		[CONNECTOR_PLATFORM_HEADER]: "win32 x64",
		[CONNECTOR_AGENT_HEADER]: "Atomic",
		[CONNECTOR_AGENT_VERSION_HEADER]: "0.12.3",
		[CONNECTOR_SANDBOX_HEADER]: "nvx",
		[CONNECTOR_SANDBOX_HYPERVISOR_HEADER]: "whp",
	}, repository);
	await pairedMachine(page, "old-laptop", undefined, repository);
	await page.goto("/machines");
}

test("the machines table: search, Tailscale's columns, rows that open their machine, and renaming there", async ({ baseURL, page }) => {
	let { login, repository } = await sharer(page, baseURL!);
	await threeMachines(page, repository);
	let table = page.getByRole("table", { name: "Your machines" });
	// A row's name starts with its favorite star's.
	let row = (name: string) =>
		table.getByRole("row", { name: new RegExp(`^(Favorite |Remove )?${name}`) });
	await expect(page.getByText("3 machines", { exact: true })).toBeVisible();
	await expect(table.getByRole("columnheader")).toHaveText([
		"Machine",
		"Owner",
		"Host",
		"Version",
		"Agent",
		"Shared",
		"Last seen",
	]);
	// A machine is its name, star and badges: no owner or repository under the name. Its owner is
	// their GitHub login in a column of its own.
	let cells = (name: string) => row(name).getByRole("cell");
	await expect(cells("build-box").nth(0)).toHaveText(/^\s*build-box\s*$/);
	await expect(cells("build-box").nth(1)).toHaveText(login);
	// Every machine connected with a checkout of octo-org/score, yet no repository shows anywhere.
	await expect(table).not.toContainText("octo-org");
	await expect(table).not.toContainText("score");
	await expect(table).not.toContainText("@github");
	await expect(page.getByRole("searchbox", { name: "Search machines" }))
		.toHaveAttribute("placeholder", "Search by name, owner, host, version, agent…");
	await shot(page, "machines-table");
	// build-box is a cloud machine, listed under its group's heading; the others are local.
	await expect(table.getByRole("rowheader", { name: "Cloud", exact: true })).toBeVisible();
	await expect(row("build-box")).toContainText("build-box.internal");
	await expect(row("build-box")).toContainText(`chopin ${RELEASE}`);
	await expect(row("build-box")).toContainText("Linux x64");
	await expect(row("build-box")).toContainText("GitHub Copilot CLI 1.0.97");
	await expect(row("build-box")).toContainText("Connected");
	// Where a machine connected from is not shown.
	await expect(row("build-box").getByRole("button", { name: /^Copy / })).toHaveCount(0);
	await expect(row("studio")).toContainText("Windows x64");
	await expect(row("old-laptop")).toContainText(/Last seen/);
	// A person has no say in where agents run, so the table doesn't mention it.
	for (let name of ["build-box", "studio", "old-laptop"]) {
		await expect(row(name)).not.toContainText("microVM");
	}

	// Sharing is off until its owner turns it on, from the row's switch, and stays on once saved.
	let sharing = row("studio").getByRole("switch", { name: "Share studio with teammates" });
	await expect(sharing).toHaveAttribute("aria-checked", "false");
	await sharing.click();
	await expect(sharing).toHaveAttribute("aria-checked", "true");
	// The switch is the row's own: it shares the machine rather than opening it.
	await expect(page).toHaveURL(/\/machines$/);
	await expect.poll(async () =>
		(await page.evaluate(async () =>
			(await (await fetch("/api/connector/machines")).json()).machines
		))
			.find((machine: { label: string }) => machine.label === "studio")?.shared
	).toBe(true);
	await page.reload();
	await expect(row("studio").getByRole("switch", { name: "Share studio with teammates" }))
		.toHaveAttribute("aria-checked", "true");
	await shot(page, "machines-table-shared");
	await expect(row("build-box").getByRole("switch", { name: "Share build-box with teammates" }))
		.toHaveAttribute("aria-checked", "false");

	// Search narrows the table, by name, owner, host, version or agent alike; never by repository.
	let search = page.getByRole("searchbox", { name: "Search machines" });
	await search.fill("atomic");
	await expect(page.getByText("1 of 3 machines", { exact: true })).toBeVisible();
	// The header row, the match's Local or Cloud heading, and the match.
	await expect(table.getByRole("row")).toHaveCount(3);
	await search.fill(login);
	await expect(page.getByText("3 of 3 machines", { exact: true })).toBeVisible();
	await search.fill("octo-org/score");
	await expect(page.getByText("0 of 3 machines", { exact: true })).toBeVisible();
	await search.fill("");

	// No row has a menu: each name is the link to its machine's page, and the row follows it.
	await expect(table.getByRole("button", { name: /^Actions for/ })).toHaveCount(0);
	await expect(row("build-box").getByRole("link")).toHaveCount(1);
	await expect(row("build-box").getByRole("link", { name: "build-box", exact: true }))
		.toHaveAttribute("href", /^\/machines\?machine=/);
	// Wide enough for every column, so the row's chevron shows beside its hover surface.
	await page.setViewportSize({ width: 1440, height: 720 });
	await search.blur();
	await row("studio").getByText("studio.local").hover();
	await shot(page, "machines-table-row-hover");
	await row("build-box").getByText("build-box.internal").click();
	await expect(page).toHaveURL(/\/machines\?machine=/);
	await expect(page.getByRole("heading", { level: 1 })).toHaveText("build-box");

	// Its name leads its settings, saved as the limits are, and the page's title follows it.
	let settings = page.getByRole("region", { name: "Settings", exact: true });
	let field = settings.getByRole("textbox", { name: "Name", exact: true });
	let save = settings.getByRole("button", { name: "Save", exact: true });
	await expect(field).toHaveValue("build-box");
	await expect(field).toHaveAccessibleDescription(
		"Shown in Chopin and in chopin status, up to 64 characters. The machine keeps its hostname.",
	);
	await expect(save).toBeDisabled();
	await field.fill("   ");
	await expect(save).toBeDisabled();
	// A rename that doesn't reach Chopin says so and keeps the new name to try again.
	await page.route("**/api/connector/machines/*/label", route => route.abort());
	await field.fill("Build box");
	await save.click();
	await expect(settings.getByRole("alert")).toHaveText(
		"Couldn't rename build-box. Check your connection, then try again.",
	);
	await expect(field).toHaveValue("Build box");
	await expect(page.getByRole("heading", { level: 1 })).toHaveText("build-box");
	await page.unroute("**/api/connector/machines/*/label");
	await field.press("Enter");
	await expect(page.getByRole("heading", { level: 1 })).toHaveText("Build box");
	await expect(settings.getByRole("alert")).toHaveCount(0);
	await expect(field).toHaveValue("Build box");
	await expect(save).toBeDisabled();
	await page.getByRole("button", { name: "Machines", exact: true }).click();
	await expect(page).toHaveURL(/\/machines$/);
	await expect(row("Build box")).toContainText("build-box.internal");

	// The keyboard stops once on a row, at its name, and Enter opens it.
	await row("Build box").getByRole("button", { name: "Favorite Build box" }).focus();
	await page.keyboard.press("Tab");
	await expect(row("Build box").getByRole("link", { name: "Build box", exact: true }))
		.toBeFocused();
	await page.mouse.move(0, 0);
	await shot(page, "machines-table-row-focus");
	await page.keyboard.press("Tab");
	await expect(row("Build box").getByRole("switch")).toBeFocused();
	await page.keyboard.press("Shift+Tab");
	await page.keyboard.press("Enter");
	await expect(page).toHaveURL(/\/machines\?machine=/);
	await expect(page.getByRole("heading", { level: 1 })).toHaveText("Build box");
});

test("on a phone, machines are rows that open their own view, where they rename", async ({ join: enter }) => {
	let login = person();
	let page = await enter(login, PHONE);
	await page.goto("/machines");
	await expect(page.getByRole("region", { name: "Add your first machine", exact: true }))
		.toBeVisible();
	await expect(page.getByRole("searchbox", { name: "Search machines" })).toHaveCount(0);
	await threeMachines(page);
	let rows = page.getByRole("region", { name: /^@mia-/ });
	await expect(rows.locator(".machines-row")).toHaveCount(3);
	await expect(rows.getByRole("img", { name: "Connected" })).toHaveCount(2);
	await expect(rows.getByRole("img", { name: /^Last seen/ })).toHaveCount(1);
	// Each row's second line: who owns it, where it runs and which chopin; never a repository.
	await expect(
		rows.locator(".machines-row").filter({ hasText: "build-box" }).locator(".machines-secondary"),
	).toHaveText(`${login} build-box.internal chopin ${RELEASE}`);
	await expect(rows.locator(".machines-row").filter({ hasText: "old-laptop" }))
		.toContainText(login);
	await expect(rows).not.toContainText("octo-org");
	await shot(page, "phone-machines-list");
	await page.getByRole("searchbox", { name: "Search machines" }).fill("studio");
	await expect(rows.locator(".machines-row")).toHaveCount(1);
	await page.getByRole("searchbox", { name: "Search machines" }).fill("");

	await rows.locator(".machines-row").filter({ hasText: "build-box" }).click();
	await expect(page).toHaveURL(/\/machines\?machine=/);
	await expect(page.getByRole("heading", { level: 1 })).toHaveText("build-box");
	// The state shows once, in the Status row, not again under the name.
	await expect(page.locator(".machines-description")).toHaveCount(0);
	await expect(page.getByRole("main").getByText("Connected", { exact: true })).toHaveCount(1);
	await expect(page.getByRole("main")).toContainText("build-box.internal");
	await expect(page.getByRole("main")).toContainText("Linux x64");
	await expect(page.getByRole("main")).not.toContainText("Address");
	// Its owner, and no repository: a machine serves every repository its owner can push to.
	await expect(page.locator(".machines-facts")).toContainText(`Owner${login}`);
	await expect(page.locator(".machines-facts")).toContainText(
		"SandboxEach agent in its own microVM (NVX on KVM)",
	);
	await expect(page.locator(".machines-facts")).not.toContainText("Repositor");
	await expect(page.getByRole("main")).not.toContainText("octo-org");
	await shot(page, "phone-machine-detail");
	await expect(page.getByRole("button", { name: /Edit machine/ })).toHaveCount(0);
	let settings = page.getByRole("region", { name: "Settings", exact: true });
	await settings.getByRole("textbox", { name: "Name", exact: true }).fill("Build box");
	await settings.getByRole("button", { name: "Save", exact: true }).click();
	await expect(page.getByRole("heading", { level: 1 })).toHaveText("Build box");

	await page.getByRole("button", { name: "Machines", exact: true }).click();
	await expect(page).toHaveURL(/\/machines$/);
	await expect(rows.locator(".machines-row").filter({ hasText: "Build box" })).toBeVisible();
});

test("a machine's page sets the CPU and memory limits its agents share, and says what each agent gets", async ({ join: enter }) => {
	let page = await enter(person());
	await pairedMachine(page, "build-box", {
		[CONNECTOR_HOST_HEADER]: "build-box.internal",
		[CONNECTOR_PLATFORM_HEADER]: "linux x64",
		...resourcesHeaders({
			host: { processors: 12, memoryMib: 31_890, multiVcpu: true },
			applied: {
				cpus: 12,
				memoryMib: 27_648,
				capped: true,
				agentProcessors: 8,
				agentMemoryMib: 16_384,
			},
		}),
	});
	await page.goto("/machines");
	await page.getByRole("table", { name: "Your machines" })
		.getByRole("link", { name: "build-box", exact: true }).click();
	await expect(page).toHaveURL(/\/machines\?machine=/);
	let resources = page.getByRole("region", { name: "Settings", exact: true });
	// Nothing saved: every processor, and the memory less the 3.5 GiB the machine keeps for itself.
	await expect(resources).toContainText("This machine has 12 logical processors");
	await expect(resources).toContainText("This machine has 31.1 GiB of memory");
	let auto = resources.getByRole("radiogroup", { name: "Each Planner" })
		.getByRole("radio", { name: /^Auto/ });
	await expect(auto).toBeChecked();
	await expect(auto).toHaveAccessibleName("Auto 8 vCPUs and 16 GiB");
	await expect(resources).toContainText("Applies to agents started from now on.");
	let cpu = resources.getByRole("slider", { name: "CPU limit" });
	let memory = resources.getByRole("slider", { name: "Memory limit" });
	await expect(cpu).toHaveAttribute("aria-valuetext", "12 CPUs");
	await expect(memory).toHaveAttribute("aria-valuetext", "27 GiB");
	let save = resources.getByRole("button", { name: "Save", exact: true });
	let reset = resources.getByRole("button", { name: "Reset to defaults" });
	await expect(save).toBeDisabled();
	await expect(reset).toBeDisabled();
	await shotOf(page.getByRole("main"), "machine-page");

	// The keys move a slider a step at a time, and what each agent gets follows.
	await cpu.focus();
	await page.keyboard.press("Home");
	for (let step = 0; step < 4; step++) await page.keyboard.press("ArrowRight");
	await expect(cpu).toHaveAttribute("aria-valuetext", "5 CPUs");
	await expect(auto).toHaveAccessibleName("Auto 4 vCPUs and 16 GiB");
	await shot(page, "machine-resources");
	await memory.focus();
	await page.keyboard.press("Home");
	for (let step = 0; step < 6; step++) await page.keyboard.press("ArrowRight");
	await expect(memory).toHaveAttribute("aria-valuetext", "8 GiB");
	await expect(auto).toHaveAccessibleName("Auto 4 vCPUs and 7 GiB");
	await save.click();
	await expect(save).toBeDisabled();
	await expect.poll(async () => {
		let listed = await (await page.request.get("/api/connector/machines")).json();
		return listed.machines[0].resources.saved;
	}).toEqual({ cpus: 5, memoryMib: 8192 });
	// Its connector applies the defaults until it hears of them, and the page says so.
	await expect(resources).toContainText(
		"Agents start with 12 CPUs and 27 GiB until chopin on this machine picks up the change.",
	);
	await reset.scrollIntoViewIfNeeded();
	await shot(page, "machine-resources-saved");
	await page.reload();
	await expect(cpu).toHaveAttribute("aria-valuetext", "5 CPUs");

	// Reset to defaults forgets them: an unsaved limit follows the host.
	await reset.click();
	await expect(cpu).toHaveAttribute("aria-valuetext", "12 CPUs");
	await expect(memory).toHaveAttribute("aria-valuetext", "27 GiB");
	await expect(reset).toBeDisabled();
});

test("a machine's page sizes each Planner and each build apart, as Codespaces offers machine types, held to its limits", async ({ join: enter }) => {
	let page = await enter(person());
	let sized = { processors: 8 as const, memoryMib: 16_384 };
	await pairedMachine(page, "build-box", {
		[CONNECTOR_HOST_HEADER]: "build-box.internal",
		[CONNECTOR_PLATFORM_HEADER]: "linux x64",
		...resourcesHeaders({
			host: { processors: 12, memoryMib: 31_890, multiVcpu: true },
			applied: {
				cpus: 12,
				memoryMib: 27_648,
				capped: true,
				agentProcessors: 8,
				agentMemoryMib: 16_384,
				sizes: { planner: sized, build: sized },
			},
		}),
	});
	await page.goto("/machines");
	await page.getByRole("table", { name: "Your machines" })
		.getByRole("link", { name: "build-box", exact: true }).click();
	let resources = page.getByRole("region", { name: "Settings", exact: true });
	let planner = resources.getByRole("radiogroup", { name: "Each Planner" });
	let build = resources.getByRole("radiogroup", { name: "Each build" });
	// Auto is chosen for both, and says what it gives under the limits.
	for (let group of [planner, build]) {
		await expect(group.getByRole("radio")).toHaveCount(6);
		await expect(size(group, "Auto")).toBeChecked();
		await expect(size(group, "Auto")).toHaveAccessibleName("Auto 8 vCPUs and 16 GiB");
	}
	// 2X-Large's 32 GiB and the GiB its microVM costs the host don't fit the 27 GiB limit.
	await expect(size(planner, "2X-Large")).toBeDisabled();
	await expect(size(planner, "2X-Large")).toHaveAccessibleName(
		"2X-Large 8 vCPUs and 32 GiB Needs a memory limit of 33 GiB",
	);
	let save = resources.getByRole("button", { name: "Save", exact: true });

	// A click chooses a Planner's size; the arrows choose a build's, skipping what can't be chosen.
	await size(planner, "Medium").click();
	await expect(size(planner, "Medium")).toBeChecked();
	await expect(size(planner, "Auto")).not.toBeChecked();
	await expect(save).toBeEnabled();
	await size(build, "Auto").focus();
	await page.keyboard.press("ArrowRight");
	await page.keyboard.press("ArrowRight");
	await expect(size(build, "Medium")).toBeChecked();
	await expect(size(build, "Medium")).toBeFocused();
	await page.keyboard.press("ArrowLeft");
	await page.keyboard.press("ArrowLeft");
	await page.keyboard.press("ArrowLeft");
	// Round past Auto to the last size that can be chosen, X-Large.
	await expect(size(build, "X-Large")).toBeChecked();
	await page.keyboard.press("ArrowRight");
	await expect(size(build, "Auto")).toBeChecked();
	await size(build, "Large").click();

	// A lower memory limit leaves Large's 8 GiB no room beside its microVM: it can't be chosen now,
	// though the build keeps it, held to the limit; the CPU limit holds X-Large's vCPUs.
	let memory = resources.getByRole("slider", { name: "Memory limit" });
	await memory.focus();
	await page.keyboard.press("Home");
	for (let step = 0; step < 6; step++) await page.keyboard.press("ArrowRight");
	await expect(memory).toHaveAttribute("aria-valuetext", "8 GiB");
	let cpu = resources.getByRole("slider", { name: "CPU limit" });
	await cpu.focus();
	await page.keyboard.press("Home");
	for (let step = 0; step < 3; step++) await page.keyboard.press("ArrowRight");
	await expect(cpu).toHaveAttribute("aria-valuetext", "4 CPUs");
	await expect(size(build, "Large")).toBeChecked();
	await expect(size(build, "Large")).toBeDisabled();
	await expect(size(build, "Large")).toHaveAccessibleName(
		"Large 4 vCPUs and 8 GiB Needs a memory limit of 9 GiB",
	);
	await expect(resources).toContainText(
		"Large doesn't fit these limits, so each build gets 4 vCPUs and 7 GiB.",
	);
	await expect(size(planner, "Medium")).toBeEnabled();
	await expect(size(planner, "Auto")).toHaveAccessibleName("Auto 4 vCPUs and 7 GiB");
	await expect(resources).not.toContainText("each Planner gets");
	await shotOf(resources, "machine-sizes");
	await save.click();
	await expect(save).toBeDisabled();
	await expect.poll(async () => {
		let listed = await (await page.request.get("/api/connector/machines")).json();
		return listed.machines[0].resources.saved;
	}).toEqual({
		cpus: 4,
		memoryMib: 8192,
		planner: { processors: 2, memoryMib: 4096 },
		build: { processors: 4, memoryMib: 8192 },
	});
	// Its connector sized them as before until it hears of the change, and the page says so.
	await expect(resources).toContainText(
		"Agents start with 12 CPUs and 27 GiB until chopin on this machine picks up the change.",
	);
	await page.reload();
	await expect(size(planner, "Medium")).toBeChecked();
	await expect(size(build, "Large")).toBeChecked();

	// Reset to defaults puts both back to Auto.
	await resources.getByRole("button", { name: "Reset to defaults" }).click();
	await expect(size(planner, "Auto")).toBeChecked();
	await expect(size(build, "Auto")).toBeChecked();
});

test("a machine's page sets how many builds it runs at once, Auto following its limits", async ({ join: enter }) => {
	let page = await enter(person());
	let sized = { processors: 8 as const, memoryMib: 16_384 };
	await pairedMachine(page, "build-box", {
		[CONNECTOR_HOST_HEADER]: "build-box.internal",
		[CONNECTOR_PLATFORM_HEADER]: "linux x64",
		...resourcesHeaders({
			host: { processors: 16, memoryMib: 65_536, multiVcpu: true },
			applied: {
				cpus: 16,
				memoryMib: 59_392,
				capped: true,
				agentProcessors: 8,
				agentMemoryMib: 16_384,
				sizes: { planner: sized, build: sized },
				builds: 2,
			},
		}),
	});
	await page.goto("/machines");
	await page.getByRole("table", { name: "Your machines" })
		.getByRole("link", { name: "build-box", exact: true }).click();
	let resources = page.getByRole("region", { name: "Settings", exact: true });
	let builds = resources.getByRole("slider", { name: "Builds at once" });
	let auto = resources.getByRole("checkbox", { name: "Auto, as many as these limits hold" });
	// Auto: 16 CPUs hold two builds of 8 vCPUs side by side.
	await expect(builds).toHaveAttribute("aria-valuetext", "2 builds");
	await expect(auto).toBeChecked();
	await expect(resources).toContainText("More builds wait, and each starts as one finishes.");
	let save = resources.getByRole("button", { name: "Save", exact: true });
	await expect(save).toBeDisabled();

	// Moving the slider chooses that many, and Auto lets go.
	await builds.focus();
	for (let step = 0; step < 2; step++) await page.keyboard.press("ArrowRight");
	await expect(builds).toHaveAttribute("aria-valuetext", "4 builds");
	await expect(auto).not.toBeChecked();
	await shotOf(resources, "machine-builds");
	await save.click();
	await expect(save).toBeDisabled();
	await expect.poll(async () => {
		let listed = await (await page.request.get("/api/connector/machines")).json();
		return listed.machines[0].resources.saved;
	}).toEqual({ builds: 4 });
	// Its connector runs two until it hears of the change, and the page says so.
	await expect(resources).toContainText(
		"2 builds run at once until chopin on this machine picks up the change.",
	);
	await page.reload();
	await expect(builds).toHaveAttribute("aria-valuetext", "4 builds");

	// Auto again follows the limits: a lower CPU limit holds one build of 8 vCPUs.
	await auto.check();
	await expect(builds).toHaveAttribute("aria-valuetext", "2 builds");
	let cpu = resources.getByRole("slider", { name: "CPU limit" });
	await cpu.focus();
	await page.keyboard.press("Home");
	for (let step = 0; step < 7; step++) await page.keyboard.press("ArrowRight");
	await expect(cpu).toHaveAttribute("aria-valuetext", "8 CPUs");
	await expect(builds).toHaveAttribute("aria-valuetext", "1 build");
	await save.click();
	await expect.poll(async () => {
		let listed = await (await page.request.get("/api/connector/machines")).json();
		return listed.machines[0].resources.saved;
	}).toEqual({ cpus: 8 });
});

test("a machine that can't run work says why and the fix while it is away, on a desktop and a phone", async ({ join: enter }) => {
	let page = await enter(person());
	let connect = await pairedMachine(page, "old-mac");
	// Its chopin can't run microVMs here, and says why: refused, and kept for the page.
	let refused = await connect({
		[CONNECTOR_SANDBOX_HEADER]: "none",
		[CONNECTOR_SANDBOX_REASON_HEADER]: "Your user can't read and write /dev/kvm.",
		[CONNECTOR_SANDBOX_FIX_HEADER]: "sudo usermod -aG kvm $USER",
	});
	expect(refused.status).toBe(409);
	await page.goto("/machines");
	let row = page.getByRole("table", { name: "Your machines" })
		.getByRole("row", { name: /old-mac/ });
	await expect(row).toContainText("Can't run work");
	await expect(row).toContainText("Your user can't read and write /dev/kvm.");
	await expect(row.locator("code")).toHaveText("sudo usermod -aG kvm $USER");

	// An older chopin is told to update, and the page says so, naming the release this Chopin
	// recommends (the connector built beside it).
	let older = await connect({
		[CONNECTOR_PROTOCOL_HEADER]: "7",
		[CONNECTOR_SANDBOX_HEADER]: "bubblewrap",
	});
	expect(older.status).toBe(409);
	await page.reload();
	await expect(row).toContainText(`Its chopin ${RELEASE} runs agents outside a microVM.`);
	await expect(row.locator("code")).toHaveText(`chopin update ${RELEASE}`);
});

test("on a phone, a machine that can't run work says why in its own view", async ({ join: enter }) => {
	let page = await enter(person(), PHONE);
	let connect = await pairedMachine(page, "old-mac");
	await connect({
		[CONNECTOR_SANDBOX_HEADER]: "none",
		[CONNECTOR_SANDBOX_REASON_HEADER]: "macOS has no hypervisor NVX can use.",
	});
	await page.goto("/machines");
	let rows = page.getByRole("region", { name: /^@mia-/ });
	await expect(rows.getByRole("img", { name: "Can't run work" })).toHaveCount(1);
	await rows.locator(".machines-row").filter({ hasText: "old-mac" }).click();
	await expect(page.locator(".machines-facts")).toContainText(
		"SandboxCan't run agents: macOS has no hypervisor NVX can use.",
	);
	await expect(page.getByRole("main")).toContainText("Can't run work");
});

test("a favorite machine: its star in the table and on the machine's page, one at a time", async ({ join: enter }) => {
	let page = await enter(person());
	await threeMachines(page);
	let table = page.getByRole("table", { name: "Your machines" });
	let row = (name: string) =>
		table.getByRole("row", { name: new RegExp(`^(Favorite |Remove )?${name}`) });
	let star = row("studio").getByRole("button", { name: "Favorite studio" });
	await expect(star).toHaveAttribute("aria-pressed", "false");
	// The outline waits for the row's hover or focus.
	expect(await star.evaluate(item => getComputedStyle(item).opacity)).toBe("0");
	await row("studio").hover();
	expect(await star.evaluate(item => getComputedStyle(item).opacity)).toBe("1");
	await star.click();
	await expect(row("studio").getByRole("button", { name: "Remove studio as favorite" }))
		.toHaveAttribute("aria-pressed", "true");
	// The star is the row's own: it doesn't open the machine.
	await expect(page).toHaveURL(/\/machines$/);
	// The machine's page sets another, and only one is ever the favorite.
	await row("build-box").getByRole("link", { name: "build-box", exact: true }).click();
	await page.getByRole("button", { name: "Set as favorite" }).click();
	await expect(page.getByRole("button", { name: "Remove favorite" }))
		.toHaveAttribute("aria-pressed", "true");
	await page.getByRole("button", { name: "Machines", exact: true }).click();
	await expect(row("build-box").getByRole("button", { name: "Remove build-box as favorite" }))
		.toHaveAttribute("aria-pressed", "true");
	await expect(row("studio").getByRole("button", { name: "Favorite studio" }))
		.toHaveAttribute("aria-pressed", "false");
	await expect(table.locator(".favorite-star[aria-pressed=true]")).toHaveCount(1);
	await page.reload();
	await expect(row("build-box").getByRole("button", { name: "Remove build-box as favorite" }))
		.toBeAttached();
	await row("studio").hover();
	await shot(page, "machines-table-favorite");
});

test("the sidebar's Machines menu sets the default machine and leads to the page", async ({ join: enter }) => {
	let page = await enter(person());
	await threeMachines(page);
	let sidebar = page.getByRole("complementary", { name: "Projects" });
	let entry = sidebar.getByRole("button", { name: /^Machines/ });
	await entry.click();
	let menu = page.getByRole("menu");
	let option = (name: string) => menu.getByRole("menuitemradio", { name: new RegExp(`^${name}`) });
	// Nothing is the default yet: any available machine runs the work.
	await expect(option("Any connected")).toHaveAttribute("aria-checked", "true");
	await expect(option("studio")).toHaveAttribute("aria-checked", "false");
	await option("studio").click();
	await expect(menu).toBeHidden();
	// The page's star agrees: the menu set the favorite, which Automatic prefers.
	let table = page.getByRole("table", { name: "Your machines" });
	await expect(table.getByRole("button", { name: "Remove studio as favorite" }))
		.toHaveAttribute("aria-pressed", "true");
	await entry.click();
	await expect(option("studio")).toHaveAttribute("aria-checked", "true");
	await option("Any connected").click();
	await expect(table.locator(".favorite-star[aria-pressed=true]")).toHaveCount(0);
	// Manage machines is the way to the full page.
	await page.goto("/");
	await entry.click();
	await menu.getByRole("menuitem", { name: "Manage machines" }).click();
	await expect(page).toHaveURL(/\/machines$/);
});

test("on a phone, a machine's row has its star, and its view sets the favorite", async ({ join: enter }) => {
	let page = await enter(person(), PHONE);
	await threeMachines(page);
	let rows = page.getByRole("region", { name: /^@mia-/ });
	let star = rows.getByRole("button", { name: "Favorite studio" });
	await expect(star).toBeVisible();
	// A 44px target.
	let box = (await star.boundingBox())!;
	let reach = await page.evaluate(
		([x, y]) => !!document.elementFromPoint(x!, y!)?.closest(".favorite-star"),
		[
			box.x + box.width / 2,
			box.y + box.height / 2 + 21,
		],
	);
	expect(reach).toBe(true);
	await star.tap();
	await expect(rows.getByRole("button", { name: "Remove studio as favorite" }))
		.toHaveAttribute("aria-pressed", "true");
	await expect(page).toHaveURL(/\/machines$/);
	await shot(page, "phone-machines-favorite");
	await rows.locator(".machines-row").filter({ hasText: "build-box" }).click();
	await expect(page).toHaveURL(/\/machines\?machine=/);
	let set = page.getByRole("button", { name: "Set as favorite" });
	await expect(set).toHaveAttribute("aria-pressed", "false");
	await set.click();
	await expect(page.getByRole("button", { name: "Remove favorite" })).toHaveAttribute(
		"aria-pressed",
		"true",
	);
	await shot(page, "phone-machine-detail-favorite");
	await page.getByRole("button", { name: "Machines", exact: true }).click();
	await expect(rows.getByRole("button", { name: "Remove build-box as favorite" })).toBeVisible();
	await expect(rows.getByRole("button", { name: "Favorite studio" })).toBeVisible();
});

test("a narrow window without touch lists machines as a phone does, not as a table", async ({ join: enter }) => {
	let page = await enter(person(), { viewport: { width: 390, height: 844 } });
	await page.goto("/machines");
	await threeMachines(page);
	let rows = page.getByRole("region", { name: /^@mia-/ });
	let table = page.getByRole("table", { name: "Your machines" });
	await expect(rows.locator(".machines-row")).toHaveCount(3);
	await expect(table).toHaveCount(0);
	await expect(page.getByRole("searchbox", { name: "Search machines" }))
		.toHaveAttribute("placeholder", "Search");
	// Nothing on the page scrolls sideways.
	let sideways = () =>
		page.evaluate(() =>
			[...document.querySelectorAll<HTMLElement>("main, main *")].filter(item =>
				item.scrollWidth > item.clientWidth + 1
				&& ["auto", "scroll"].includes(getComputedStyle(item).overflowX)
			).length
		);
	expect(await sideways()).toBe(0);
	await shot(page, "narrow-machines-list");
	// A row opens the machine's own view there too.
	await rows.locator(".machines-row").filter({ hasText: "build-box" }).click();
	await expect(page).toHaveURL(/\/machines\?machine=/);
	await expect(page.getByRole("heading", { level: 1 })).toHaveText("build-box");
	await page.getByRole("button", { name: "Machines", exact: true }).click();
	await expect(page).toHaveURL(/\/machines$/);

	// Wider than a phone, the table returns.
	await page.setViewportSize({ width: 1024, height: 844 });
	await expect(table).toBeVisible();
	await expect(rows.locator(".machines-row")).toHaveCount(0);
	await page.setViewportSize({ width: 390, height: 844 });
	await expect(rows.locator(".machines-row")).toHaveCount(3);
});
