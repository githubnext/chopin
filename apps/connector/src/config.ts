import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { SandboxSettings } from "./sandbox-policy";
import type { ServiceProgram } from "./service";
import { writeWholeLater } from "./whole-file";

/** The service `chopin service install` set up, so status, restart and reinstall know it. */
export type InstalledService = ServiceProgram & {
	/** The chopin version that installed it; an older chopin refuses to replace it. */
	version: string;
	installedAt: number;
	/** What the service runs: install's copy of the last connect. */
	settings?: ConnectSettings;
};

/** What a `chopin connect` that connected ran, which `chopin service install` copies. */
export type ConnectSettings = {
	/** The Chopin origin connect connected to: CHOPIN_URL, or the default. */
	server: string;
	/**
	 * The checkouts `--checkout` registered, by GitHub repository (`owner/name`) to their absolute
	 * root. Work in any other repository its owner can push to runs in a clone made on demand.
	 */
	checkouts?: Record<string, string>;
	/** The one checkout an older chopin connected, which this one registers. */
	checkout?: string;
	/** The built-in agent `--agent` named, whose command and variables `command` and `env` hold. */
	agent?: string;
	/** The agent's ACP command, as `connect` takes it after `--`. */
	command: string[];
	/** Documents whose Planner backend connect runs, and the backend's command words. */
	planners: string[];
	plannerCommand: string[];
	/** `--env` variables for the agent and the Planner backend. Stored here, so not for secrets. */
	env?: Record<string, string>;
	/** `--keep-runs`: how many finished runs' worktrees to keep, 0 for all; absent keeps 15. */
	keepRuns?: number;
	/** `--sandbox-host`, `--sandbox-write` and `--sandbox-hide`. */
	sandbox?: SandboxSettings;
	/** `--install`: the commands that install the agent in its microVMs' image, when it isn't built in. */
	install?: string[];
	/** `--planner-install`: the commands that install the Planner command in its image. */
	plannerInstall?: string[];
	/** `--install-from`: the folder, by absolute path, those install commands read in the build. */
	installFrom?: string;
	/** `--no-planner-spare`: false, and no spare Planners start; absent runs them. */
	plannerSpare?: false;
	/**
	 * `--pool`: a pool machine, which the server owns and shares with every person it admits. Every
	 * launch on it is a guest launch (see `guests.ts`).
	 */
	pool?: true;
	/** `--capability`: what the machine has that a launch may need, beside its OS and architecture. */
	capabilities?: string[];
	/**
	 * `--attest <audience>`: the audience a pool machine paired with its Azure VM's attested identity
	 * for (see `vmIdentity`), kept to say so; nothing pairs with it again. No secret.
	 */
	attest?: string;
	/**
	 * What `chopin connect --pool --prepare` staged for these settings, as a machine image is made: a
	 * connect at the image's boot runs on them, given no settings of its own, and refuses to start
	 * when what is staged differs from what was recorded.
	 */
	prepared?: PreparedPool;
};

/** What `--prepare` staged: by which chopin, the MXC program, and the folder the installs read. */
export type PreparedPool = {
	/** The chopin version that prepared it. */
	version: string;
	/** The MXC release staged, and the SHA-256 of the program its launches run on. */
	mxc: { version: string; sha256: string };
	/** The digest of what `--install-from` held when the tools were built (see `installInputs`). */
	installFrom?: string;
	/** The tools built for the launches' programs (see `mxcTools`), by key. */
	tools: string[];
};

/**
 * config.json in the state directory: what `chopin connect` and `chopin service install` stored.
 * Only you can read it (mode 0600). The machine token stays in machine.json; `--env` values live
 * here, so a secret belongs in the agent's own login instead.
 */
export type Config = {
	connect?: ConnectSettings;
	service?: InstalledService;
	/** Each agent program's name and version as it last answered ACP initialize, for Chopin's list. */
	agents?: Record<string, { name: string; version?: string }>;
};

export function configFile(directory: string) {
	return join(directory, "config.json");
}

export async function readConfig(directory: string): Promise<Config> {
	try {
		let value = JSON.parse(await readFile(configFile(directory), "utf8")) as Config;
		return value && typeof value === "object" ? value : {};
	} catch {
		return {};
	}
}

/** Read, change and write config.json whole (`writeWhole`). */
export async function updateConfig(directory: string, change: (value: Config) => void) {
	await mkdir(directory, { recursive: true, mode: 0o700 });
	let value = await readConfig(directory);
	change(value);
	await writeWholeLater(configFile(directory), JSON.stringify(value, null, "\t") + "\n");
}
