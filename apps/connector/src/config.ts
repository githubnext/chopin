import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SandboxSettings } from "./sandbox-policy";
import type { ServiceProgram } from "./service";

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

/**
 * Read, change and write config.json whole, through a temporary file and a rename. The file is
 * made, never opened: one already at its random name, as a launch could have put there, is passed
 * over for another name.
 */
export async function updateConfig(directory: string, change: (value: Config) => void) {
	await mkdir(directory, { recursive: true, mode: 0o700 });
	let value = await readConfig(directory);
	change(value);
	let path = configFile(directory);
	for (;;) {
		let temporary = `${path}.${randomBytes(8).toString("hex")}.tmp`;
		try {
			await writeFile(temporary, JSON.stringify(value, null, "\t") + "\n", {
				mode: 0o600,
				flag: "wx",
			});
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
			throw error;
		}
		await rename(temporary, path);
		return;
	}
}
