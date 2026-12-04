import { spawn } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { fetchTo } from "./download";
import { builtInRecipe, type ImageRecipe, incompleteCommand } from "./images";
import { guestProgram, programAt, type SupportHost } from "./launch-spec";
import type { Output } from "./output";
import { hostSize, type ResourcePool, resourcePool, savedLimits } from "./resources";
import {
	MachineUnsupported,
	MXC_POOL_LEAD,
	type Sandbox,
	systemSupportHost,
	type Unsupported,
	WINDOWS_UNSUPPORTED_LEAD,
} from "./sandbox";
import type { SandboxSettings } from "./sandbox-policy";
import {
	HELPER_VERSION,
	HelperRefused,
	helperTooOld,
	type SessionHelper,
	sessionHelper,
} from "./windows-helper";
import {
	ensureMxc,
	installedMxc,
	installedWxcExec,
	MXC_RELEASE,
	probeMxc,
	systemLxcExec,
} from "./windows-mxc";
import { createMxcSandbox, mxcLinuxSupport } from "./mxc-sandbox";
import { mxcTools, notPrepared } from "./mxc-tools";
import { createWindowsSandbox } from "./windows-sandbox";
import { windowsSignIn } from "./windows-setup";
import { poolSignInWords, signInRefusal, type WindowsSignIn } from "./windows-signin";
import { shownText } from "./terminal-text";

/** A command chopin can't make tools for: nothing starts, and the words say what to add. */
export class NoRecipe extends Error {
	override name = "NoRecipe";
}

/**
 * The recipe of the tools `command`'s program runs from: a built-in agent's, or the commands the
 * operator gave (`--install`, `--planner-install`), which read the folder `from` (`--install-from`).
 * One with neither is refused, naming the option.
 */
export function recipeFor(
	command: string[],
	install: string[] | undefined,
	option: string,
	from?: string,
): [string, ImageRecipe] {
	let program = guestProgram(command[programAt(command)] ?? "", process.platform);
	// Each is one line of the tools' build, which stops at the first that fails.
	for (let line of install ?? []) {
		let why = incompleteCommand(line);
		if (why) {
			throw new NoRecipe(
				`${option} ${
					JSON.stringify(line)
				} isn't a whole command: it ${why}. Give each ${option} one complete command, joining the lines of a longer one with ; or &&.`,
			);
		}
	}
	if (install?.length) {
		return [program, { name: program, install, programs: [program], ...from ? { from } : {} }];
	}
	let recipe = builtInRecipe(program, process.platform);
	if (recipe) return [program, recipe];
	let where = process.platform === "win32" ? "a Windows session" : "an MXC sandbox";
	throw new NoRecipe(
		`chopin runs ${program} in ${where} of its own and doesn't know how to install it there. Add ${option} '<the command that installs it>', such as ${option} 'npm install -g ${program}', then run this command again.`,
	);
}

/**
 * The tools a machine's agents run from, by program: the agent's, and the Planner command's when it
 * has one. Refuses a command chopin can't make tools for before anything is paired.
 */
export function machineRecipes(options: {
	command: string[];
	plannerCommand?: string[];
	install?: string[];
	plannerInstall?: string[];
	/** `--install-from`: the folder the install commands read. */
	installFrom?: string;
}): Map<string, ImageRecipe> {
	let [agent, recipe] = recipeFor(
		options.command,
		options.install,
		"--install",
		options.installFrom,
	);
	let recipes = new Map<string, ImageRecipe>([[agent, { ...recipe, runs: ["agent"] }]]);
	if (options.plannerCommand?.length) {
		let [program, recipe] = recipeFor(
			options.plannerCommand,
			options.plannerInstall,
			"--planner-install",
			options.installFrom,
		);
		// A launch finds its tools by its program, so a Planner command that starts the agent's
		// program runs from the same tools the agent does.
		recipes.set(program, {
			...recipe,
			runs: program === agent ? ["agent", "planner"] : ["planner"],
		});
	}
	return recipes;
}

/**
 * What `chopin connect` says as it builds a Windows tools directory, which takes a minute or two
 * once: whose it is, and for the Planner's, that it is built now so the first document's Planner
 * starts at once.
 */
export function buildingWords(recipes: ImageRecipe[]): string {
	let agents = [
		...new Set(
			recipes.filter(item => !item.runs || item.runs.includes("agent")).map(item => item.name),
		),
	];
	let planner = recipes.find(item => item.runs?.includes("planner"))?.name;
	let made = builtName(recipes);
	if (!planner) return `Building ${made} for its Windows sessions (a minute or two, once).`;
	let why = "(a minute or two, once, so the first document's Planner starts at once)";
	return agents.length
		? `Building one tools directory for ${agents.join(" and ")} and the Planner (${planner}), `
			+ `whose installs are the same, for their Windows sessions ${why}.`
		: `Building the Planner's tools (${planner}) for its Windows sessions ${why}.`;
}

/** What is built for `recipes` on Windows: a tools directory, for Windows sessions. */
function builtName(recipes: ImageRecipe[]) {
	let names = [...new Set(recipes.map(item => item.name))];
	return names.length === 1
		? `${names[0]}'s tools`
		: `the tools ${names.slice(0, -1).join(", ")} and ${names.at(-1)} share`;
}

/**
 * Unpacks a package with `tar`, which reads `.zip` too on Windows 10 and later: Windows' own there,
 * never one a folder on the PATH has first, such as Git's GNU tar, which reads `C:` as a host.
 */
function unpack(archive: string, into: string) {
	let tar = process.platform === "win32"
		? join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe")
		: "tar";
	return new Promise<void>((resolve, reject) => {
		let child = spawn(tar, [archive.endsWith(".zip") ? "-xf" : "-xzf", archive, "-C", into], {
			stdio: ["ignore", "ignore", "pipe"],
			windowsHide: true,
		});
		let errors = "";
		child.stderr.on("data", chunk => errors += chunk);
		child.once("error", reject);
		child.once(
			"close",
			code =>
				code === 0
					? resolve()
					: reject(new Error(`tar couldn't unpack ${archive}: ${errors.trim()}`)),
		);
	});
}

/**
 * The machine's sandboxes, ready to start agents: on Linux MXC sandboxes (see `openMxcSandbox`), on
 * Windows Windows sessions (see `openWindowsSandbox`), with the tools every launch here needs built,
 * the agent's and the Planner command's. A machine that can't run them throws `MachineUnsupported`
 * saying why; a build that fails throws its own words.
 */
export async function openMachineSandbox(options: {
	directory: string;
	server: string;
	settings?: SandboxSettings;
	/** The tools to build, by program (see `machineRecipes`). */
	recipes: Map<string, ImageRecipe>;
	output: Output;
	refused?: (host: string, port: number, why: string) => void;
	host?: SupportHost;
	/**
	 * False for a check beside the running connector (`service install`), which leaves its launches'
	 * folders as they are (see `MxcSandboxOptions.prune`).
	 */
	prune?: boolean;
	/**
	 * The machine's resources (see `resourcePool`); without them, the limits Chopin last said were
	 * saved, held together by nothing, as a check beside the running connector has them.
	 */
	pool?: ResourcePool;
	/** What Windows says of the sign-in chopin runs in; asked of Windows unless a test says. */
	signIn?: () => Promise<WindowsSignIn>;
	/**
	 * A pool machine prepared for its image (`--prepare`): it installs and builds nothing, and refuses
	 * to start when what it needs isn't staged.
	 */
	prepared?: boolean;
}): Promise<Sandbox> {
	if ((options.host ?? systemSupportHost()).platform === "win32") {
		return openWindowsSandbox(options);
	}
	return openMxcSandbox(options);
}

/** Why a machine whose session helper can't give a launch a network of its own can't run work. */
export const NETWORK_UNSUPPORTED_LEAD =
	"This machine can't run Chopin's work: Chopin gives each agent a network of its own, which Windows didn't make here.";

/**
 * Why the session helper `helper` can't serve this chopin's launches, before any is taken: it can't
 * be reached, it is older than this chopin needs, or Windows doesn't give a launch a network of its
 * own here, which it checks by making one and deleting it again. It fails closed: a check that
 * can't run refuses the machine as one that fails does. Undefined where it can.
 */
export async function sessionHelperRefusal(
	helper: Pick<SessionHelper, "status" | "probe">,
): Promise<Unsupported | undefined> {
	let refused = (reason: string, fix?: string, lead = WINDOWS_UNSUPPORTED_LEAD): Unsupported => ({
		supported: false,
		lead,
		reason,
		...fix ? { fix } : {},
	});
	let version: string;
	try {
		version = await helper.status();
	} catch (error) {
		// What the helper said already says what to do.
		return refused(error instanceof Error ? error.message : String(error));
	}
	if (helperTooOld(version)) {
		return refused(
			`Chopin's session helper here is version ${version}, older than this chopin needs (${HELPER_VERSION}) to check this machine before it takes any work.`,
			"Run `chopin windows setup` from your own shell to update it; Windows asks an administrator to approve it.",
		);
	}
	try {
		await helper.probe();
	} catch (error) {
		let said = error instanceof Error ? error.message : String(error);
		return refused(
			error instanceof HelperRefused && error.code === "network-unavailable"
				? said
				: `chopin couldn't check that Windows makes a launch a network of its own here (${said}).`,
			"Turn on the Windows feature Containers-HNS, which brings the Host Networking Service (`Enable-WindowsOptionalFeature -Online -FeatureName Containers-HNS -All`, as an administrator), restart Windows, then start chopin again.",
			NETWORK_UNSUPPORTED_LEAD,
		);
	}
	return undefined;
}

/**
 * Whether this Linux pool machine's MXC runs launches apart (see `mxcLinuxSupport`), MXC installed
 * first where the image has none of root's: what `pair --pool` asks before it pairs, as a connect
 * does before it connects. Throws `MachineUnsupported` saying what the image must add.
 */
export async function checkMxcPool(directory: string, output: Output, host = systemSupportHost()) {
	if (host.arch !== "x64") {
		throw new MachineUnsupported({
			supported: false,
			lead: MXC_POOL_LEAD,
			reason: `This machine is ${host.arch}; a Linux pool machine runs on x86_64.`,
		});
	}
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	let lxcExec = systemLxcExec("x64")
		?? await ensureMxc(realpathSync(directory), "x64", fetchTo, unpack, {
			program: "lxc-exec",
			installing: () =>
				output.say(
					output.style.dim(
						`… Installing MXC ${MXC_RELEASE.version}, which runs each agent in a sandbox of its own (about 40 MB, once).`,
					),
				),
		});
	let support = await mxcLinuxSupport(lxcExec);
	if (!support.supported) {
		throw new MachineUnsupported({
			supported: false,
			lead: MXC_POOL_LEAD,
			reason: support.reason,
			...support.fix ? { fix: support.fix } : {},
		});
	}
}

/**
 * A Linux pool machine's MXC sandboxes, ready to start agents: MXC installed, asked whether it can
 * hold a launch to the proxy and keep it from capabilities of its own (see `mxcLinuxSupport`), which
 * fails closed, and every agent's tools installed. One that can't throws `MachineUnsupported` saying
 * why and what the machine's image must add.
 */
async function openMxcSandbox(options: Parameters<typeof openMachineSandbox>[0]): Promise<Sandbox> {
	let { output, recipes } = options;
	let host = options.host ?? systemSupportHost();
	let unsupported = (reason: string, fix?: string) =>
		new MachineUnsupported({
			supported: false,
			lead: MXC_POOL_LEAD,
			reason,
			...fix ? { fix } : {},
		});
	// Its agents' tools run on the pinned Node.js, which is x86_64's.
	let arch = host.arch;
	if (arch !== "x64") {
		throw unsupported(`This machine is ${arch}; a Linux pool machine runs on x86_64.`);
	}
	// Every path a launch is given is named as it really is: its sandbox sees each at that path.
	mkdirSync(options.directory, { recursive: true, mode: 0o700 });
	let directory = realpathSync(options.directory);
	// The image's own, root's, where it installed one; else chopin's, in its state directory.
	let lxcExec = systemLxcExec(arch) ?? (options.prepared
		? installedMxc(directory, arch, "lxc-exec")
		: await ensureMxc(directory, arch, fetchTo, unpack, {
			program: "lxc-exec",
			installing: () =>
				output.say(
					output.style.dim(
						`… Installing MXC ${MXC_RELEASE.version}, which runs each agent in a sandbox of its own (about 40 MB, once).`,
					),
				),
		}));
	if (!lxcExec) throw new Error(notPrepared(`MXC ${MXC_RELEASE.version}`));
	let support = await mxcLinuxSupport(lxcExec);
	if (!support.supported) throw unsupported(support.reason, support.fix);
	let tools = await mxcTools(recipes.values(), {
		base: directory,
		download: fetchTo,
		...options.prepared ? { prepared: true } : {},
		building: recipe =>
			output.say(
				output.style.dim(`… Installing ${recipe.name} for this machine's sandboxes (once).`),
			),
	});
	let pool = options.pool ?? resourcePool({
		host: hostSize(),
		saved: await savedLimits(directory, options.server),
	});
	return createMxcSandbox({
		directory: directory,
		server: options.server,
		pool,
		lxcExec,
		tools,
		mxc: { version: MXC_RELEASE.version, sha256: MXC_RELEASE.lxcExec[arch] },
		...options.prune === false ? { prune: false } : {},
		...options.settings ? { settings: options.settings } : {},
		...options.refused ? { refused: options.refused } : {},
	});
}

/**
 * The machine's Windows sessions, ready to start agents: MXC installed, this Windows asked whether
 * it can make isolation sessions, the session helper asked whether it is there, and every tools
 * directory a launch here needs built. One that can't throws `MachineUnsupported` saying why.
 */
async function openWindowsSandbox(
	options: Parameters<typeof openMachineSandbox>[0],
): Promise<Sandbox> {
	let { output, recipes } = options;
	let host = options.host ?? systemSupportHost();
	let arch = host.arch === "x64" || host.arch === "arm64"
		? host.arch as "x64" | "arm64"
		: undefined;
	let unsupported = (reason: string, fix?: string, lead = WINDOWS_UNSUPPORTED_LEAD) =>
		new MachineUnsupported({
			supported: false,
			lead,
			reason,
			...fix ? { fix } : {},
		});
	if (!arch) throw unsupported(`This machine is ${host.arch}.`);
	// Before anything is downloaded: Windows makes isolation sessions only for a program in a sign-in.
	let signIn = await (options.signIn ?? windowsSignIn)().catch(() => undefined);
	let refusal = signIn && signInRefusal(signIn);
	if (refusal) throw unsupported(refusal.reason, refusal.fix, refusal.lead);
	if (signIn) {
		for (let line of poolSignInWords(signIn)) output.error(line);
	}
	// A prepared image's MXC is the one `--prepare` installed, the pinned one, or nothing starts.
	let wxcExec = options.prepared
		? installedWxcExec(options.directory, arch)
		: await ensureMxc(options.directory, arch, fetchTo, unpack, {
			installing: () =>
				output.say(
					output.style.dim(
						`… Installing MXC ${MXC_RELEASE.version}, which runs each agent in a Windows session of its own (about 40 MB, once).`,
					),
				),
		});
	if (!wxcExec) throw new Error(notPrepared(`MXC ${MXC_RELEASE.version}`));
	let probe = await probeMxc(wxcExec);
	if (!probe.isolationSessions) {
		throw unsupported(
			`Windows says it can't make isolation sessions here${
				probe.error ? ` (${probe.error})` : ""
			}.`,
			"Update to Windows 11 26H2, build 26300.9550 or later, then run `chopin windows setup` from your own shell; Windows asks an administrator to approve it.",
		);
	}
	let refused = await sessionHelperRefusal(sessionHelper());
	if (refused) throw new MachineUnsupported(refused);
	let pool = options.pool ?? resourcePool({
		host: hostSize(),
		saved: await savedLimits(options.directory, options.server),
	});
	return createWindowsSandbox({
		directory: options.directory,
		server: options.server,
		...options.settings ? { settings: options.settings } : {},
		recipes,
		pool,
		wxcExec,
		mxc: { version: MXC_RELEASE.version, sha256: MXC_RELEASE.wxcExec[arch] },
		...options.prepared ? { prepared: true } : {},
		download: fetchTo,
		building: recipes => output.say(output.style.dim(`… ${buildingWords(recipes)}`)),
		waiting: recipes =>
			output.say(
				output.style.dim(
					`… Waiting for another chopin on this machine to finish building ${builtName(recipes)}.`,
				),
			),
		...options.refused ? { refused: options.refused } : {},
		unended: (what, why) =>
			output.error(
				`Windows didn't end the session of ${shownText(what)}: ${
					shownText(why)
				}. chopin ends it the next time it starts.`,
			),
	});
}
