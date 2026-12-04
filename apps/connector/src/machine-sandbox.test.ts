import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { buildingWords, machineRecipes, openMachineSandbox } from "./machine-sandbox";
import { createOutput } from "./output";
import { MachineUnsupported } from "./sandbox";
import { MXC_RELEASE, mxcDirectory } from "./windows-mxc";

test("connect says each image it builds, and that the Planner's is built now so the first document's Planner starts at once", () => {
	let recipes = (plannerInstall?: string) => [
		...machineRecipes({
			command: ["my-agent", "--acp"],
			install: ["npm install -g my-agent"],
			...plannerInstall
				? { plannerCommand: ["my-planner"], plannerInstall: [plannerInstall] }
				: {},
		}).values(),
	];
	expect(buildingWords(recipes())).toBe(
		"Building my-agent's image for its microVMs (a minute or two, once).",
	);
	let [agent, planner] = recipes("npm install -g my-planner");
	expect(buildingWords([agent!])).toBe(
		"Building my-agent's image for its microVMs (a minute or two, once).",
	);
	expect(buildingWords([planner!])).toBe(
		"Building the Planner's image (my-planner) for its microVMs (a minute or two, once, so the "
			+ "first document's Planner starts at once).",
	);
	// A Planner command that starts the agent's own program runs from the agent's image.
	expect(
		buildingWords([
			...machineRecipes({
				command: ["node", "agent.mjs"],
				install: ["true"],
				plannerCommand: ["node", "planner.mjs"],
				plannerInstall: ["true"],
			}).values(),
		]),
	).toBe(
		"Building one image for node and the Planner (node), whose installs are the same, for their "
			+ "microVMs (a minute or two, once, so the first document's Planner starts at once).",
	);
	expect(buildingWords(recipes("npm install -g my-agent"))).toBe(
		"Building one image for my-agent and the Planner (my-planner), whose installs are the same, "
			+ "for their microVMs (a minute or two, once, so the first document's Planner starts at "
			+ "once).",
	);
});

test("on Windows, what connect builds is named as tools for Windows sessions, never as an image for microVMs", () => {
	let [agent, planner] = machineRecipes({
		command: ["my-agent", "--acp"],
		install: ["npm install -g my-agent"],
		plannerCommand: ["my-planner"],
		plannerInstall: ["npm install -g my-planner"],
	}).values();
	expect(buildingWords([agent!], "win32")).toBe(
		"Building my-agent's tools for its Windows sessions (a minute or two, once).",
	);
	expect(buildingWords([planner!], "win32")).toBe(
		"Building the Planner's tools (my-planner) for its Windows sessions (a minute or two, once, so "
			+ "the first document's Planner starts at once).",
	);
	expect(buildingWords([agent!, planner!], "win32")).toBe(
		"Building one tools directory for my-agent and the Planner (my-planner), whose installs are the "
			+ "same, for their Windows sessions (a minute or two, once, so the first document's Planner "
			+ "starts at once).",
	);
});

test("an --install or --planner-install that isn't a whole command is refused before anything is built, naming it and why", () => {
	expect(() =>
		machineRecipes({ command: ["my-agent"], install: ["curl -fsSL https://example.com/a.sh |"] })
	).toThrow(
		'--install "curl -fsSL https://example.com/a.sh |" isn\'t a whole command: it ends with |, '
			+ "which the next command would finish. Give each --install one complete command, joining "
			+ "the lines of a longer one with ; or &&.",
	);
	expect(() =>
		machineRecipes({
			command: ["my-agent"],
			install: ["npm install -g my-agent"],
			plannerCommand: ["my-planner"],
			plannerInstall: ["cat > /tmp/p <<EOF"],
		})
	).toThrow(
		'--planner-install "cat > /tmp/p <<EOF" isn\'t a whole command: it starts a here-document',
	);
});

test("a Windows chopin in the services' session is refused before anything is downloaded, saying why", async () => {
	let directory = mkdtempSync(join(tmpdir(), "chopin-machine-sandbox-"));
	try {
		let opened = openMachineSandbox({
			directory,
			server: "https://chopin.example",
			recipes: new Map(),
			output: createOutput(new PassThrough(), new PassThrough(), {}),
			host: { platform: "win32", arch: "x64", exists: () => false, readWrite: () => false },
			signIn: async () => ({ account: "VM1\\pool", computer: "VM1", session: 0 }),
		});
		let refused = await opened.then(() => undefined, (error: unknown) => error);
		expect(refused).toBeInstanceOf(MachineUnsupported);
		expect((refused as MachineUnsupported).message).toBe(
			"chopin can't run Chopin's work from here: Windows makes the session each agent runs in only for a program in a sign-in. This chopin runs in Windows' session 0, where services run.\nFix: Run chopin in a Windows sign-in: `chopin service install` starts it each time you sign in. On a machine no one signs in to, have Windows sign a local user of chopin's own in at boot (auto-logon), and install the service as that user.",
		);
		expect((refused as MachineUnsupported).message).toContain(
			"Fix: Run chopin in a Windows sign-in",
		);
		expect(existsSync(join(directory, "mxc"))).toBe(false);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("a prepared Windows pool image's boot installs no MXC: it starts nothing when the staged wxc-exec is missing or isn't the pinned one", async () => {
	let directory = mkdtempSync(join(tmpdir(), "chopin-machine-sandbox-"));
	let open = () =>
		openMachineSandbox({
			directory,
			server: "https://chopin.example",
			recipes: new Map(),
			output: createOutput(new PassThrough(), new PassThrough(), {}),
			host: { platform: "win32", arch: "x64", exists: () => false, readWrite: () => false },
			signIn: async () => ({
				account: "VM1\\pool",
				computer: "VM1",
				session: 1,
				autoLogon: "VM1\\pool",
			}),
			poolMachine: true,
			prepared: true,
		}).then(() => undefined, (error: unknown) => error as Error);
	let refusal =
		`This pool machine was prepared for its image, which installs nothing as it starts, and has no MXC ${MXC_RELEASE.version}. Make the image again with chopin connect --pool --prepare.`;
	try {
		expect((await open())?.message).toBe(refusal);
		expect(existsSync(join(directory, "mxc"))).toBe(false);
		// Another program where the pinned one was staged is refused as well, and left as it is.
		let staged = join(mxcDirectory(directory), "bin", "x64", "wxc-exec.exe");
		mkdirSync(join(staged, ".."), { recursive: true });
		writeFileSync(staged, "not the pinned wxc-exec");
		expect((await open())?.message).toBe(refusal);
		expect(readFileSync(staged, "utf8")).toBe("not the pinned wxc-exec");
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
