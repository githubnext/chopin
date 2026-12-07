import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { SandboxSettings } from "./sandbox-policy";
import type { ServiceProgram } from "./service";
import { writeWholeLater } from "./whole-file";

/** The service `connect --install-service` set up, so status and a later install know it. */
export type InstalledService = ServiceProgram & {
	/** The chopin version that installed it. */
	version: string;
	installedAt: number;
	/** What the service runs: install's copy of the last connect. */
	settings?: ConnectSettings;
};

/** What a `chopin connect` that connected ran, which `--install-service` copies. */
export type ConnectSettings = {
	/** The Chopin origin connect connected to: CHOPIN_URL, or the default. */
	server: string;
	/** The built-in agent `--agent` named, whose command and variables `command` and `env` hold. */
	agent?: string;
	/** The agent's ACP command, as `connect` takes it after `--`. */
	command: string[];
	/** The Planner backend's command words, which the Planners Chopin asks for run. */
	plannerCommand: string[];
	/** Hosted services declared for the Planner command (`--planner-uses`), such as `["relay-git"]`. */
	plannerUses?: string[];
	/**
	 * `--env` variables for every launch's agent and Planner backend. Stored here, so not for
	 * secrets.
	 */
	env?: Record<string, string>;
	/** `--sandbox-host`. */
	sandbox?: SandboxSettings;
	/** `--install`: the commands that install the agent's tools for its launches, when it isn't built in. */
	install?: string[];
	/** `--planner-install`: the commands that install the Planner command in its image. */
	plannerInstall?: string[];
	/** `--install-from`: the folder, by absolute path, those install commands read in the build. */
	installFrom?: string;
	/**
	 * A pool machine, which the server owns and shares with every person it admits, as every
	 * machine is: every launch on it is a guest launch (see `guests.ts`). Kept for the settings an
	 * earlier chopin reads.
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
	 * What `chopin init` staged for these settings, as a machine image is made: a
	 * connect at the image's boot runs on them, given no settings of its own, and refuses to start
	 * when what is staged differs from what was recorded.
	 */
	prepared?: PreparedPool;
	/** Where a Linux pool image keeps its snapshot tools and its image helper, as `init` was told. */
	image?: PoolImage;
};

/**
 * A Linux pool image's snapshot tools, which only `chopin init` takes: the boot's `connect` and the
 * service run on what it saved, and each checks at start that only root could have placed them
 * (see `hostSnapshotPaths`).
 */
export type PoolImage = {
	/**
	 * `--snapshot-root`: the image's snapshot disk, by absolute path. Its engine is
	 * `engine/bin/atomic` under it, with that release's packages in `engine/node_modules`.
	 */
	snapshotRoot?: string;
	/** `--image-helper`: the Unix socket of the image's privileged helper, by absolute path. */
	imageHelper?: string;
	/** `--snapshot-image-size`: how large a repository base image built on the host is, in bytes. */
	snapshotImageBytes?: number;
	/**
	 * `--guest-size CPUS:MEMORY_MIB`: each guest virtual machine's size; with it, repository bases are
	 * built in guest machines the image helper starts (see `poolGuests`).
	 */
	guestSize?: { cpus: number; memoryMiB: number };
};

/** What `init` staged: by which chopin, the MXC program, and the folder the installs read. */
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
 * config.json in the state directory: what `chopin connect` and `--install-service` stored.
 * Only you can read it (mode 0600). The machine token stays in machine.json; `--env` values live
 * here, so a secret belongs in the agent's own login instead.
 */
export type CachedAgent = {
	name: string;
	version?: string;
	uses?: string[];
	/** Fingerprint of the agent executable or staged tools when it was probed, to re-probe on change. */
	binary?: string;
};

export type Config = {
	connect?: ConnectSettings;
	service?: InstalledService;
	/** Each agent program's name, version and declared services as it last answered ACP initialize. */
	agents?: Record<string, CachedAgent>;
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
 * The change to each config.json this process is making, by its full path: the next one waits for it.
 */
let changing = new Map<string, Promise<void>>();

/**
 * Read, change and write config.json whole (`writeWhole`). The changes this process makes to one
 * file go one at a time, in the order asked, each to what the one before it wrote: a connect's
 * settings and the agent its probe heard are saved at the same moment, and two changes that read
 * the file together would each write it without the other's. One that fails stops none after it.
 */
export async function updateConfig(directory: string, change: (value: Config) => void) {
	let file = resolve(configFile(directory));
	let before = changing.get(file);
	let done = Promise.withResolvers<void>();
	changing.set(file, done.promise);
	try {
		await before;
		await mkdir(directory, { recursive: true, mode: 0o700 });
		let value = await readConfig(directory);
		change(value);
		await writeWholeLater(file, JSON.stringify(value, null, "\t") + "\n");
	} finally {
		if (changing.get(file) === done.promise) changing.delete(file);
		done.resolve();
	}
}
