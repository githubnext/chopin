/**
 * The coding agents the Machines page and the setup guide offer for `chopin connect`, which also
 * names one's install and sign-in commands when its program is missing. Each is checked against
 * its own documentation; the guide's tables come from this list, and a test keeps them the same.
 * Commands are lists of words, so each shell can quote them its own way.
 */

export type InstallStep = string[] | { sh: string; powershell: string };

export interface CodingAgent {
	id: string;
	name: string;
	/**
	 * Commands that install it globally, so the service finds a stable binary. Plain word lists
	 * quote per shell; shell-specific lines cover native installers such as curl/sh and irm/iex.
	 */
	install: InstallStep[];
	/** Signs in once on this machine; `afterward` says what to do in a session the command opens. */
	signIn: { command: string[]; afterward?: string };
	/**
	 * The oldest Node.js its packages run on, as `major` or `major.minor`, from their `engines` and
	 * checked by `bun run verify:agents`.
	 */
	node: string;
	/**
	 * What its microVM image installs, at the versions this release pins: shown in the agent tables
	 * and installed with `npm install -g` unless `imageInstall` names custom build commands.
	 */
	image: string[];
	/** Shell commands that install the agent into its microVM image when `npm install -g` alone is not enough. */
	imageInstall?: string[];
	/**
	 * Windows PowerShell commands that install the agent into a Windows machine's tools directory when
	 * `npm install -g` alone is not enough there.
	 */
	imageInstallWindows?: string[];
	/** Extra executables beyond `acp[0]` that must be present in the built image. */
	imagePrograms?: string[];
	/** The ACP command `chopin connect --agent <id>` starts. */
	acp: string[];
	/** Words between `acp` and extra arguments given after `--`, when the adapter wants a separator. */
	passthrough?: string[];
	/** `--env KEY=VALUE` variables the agent needs under Chopin. */
	env: string[];
	/**
	 * Whether it can run under the background service, where nobody can answer a permission prompt;
	 * if not, the setting that makes it approve its own tools.
	 */
	unattended: true | { setting: string };
	docs: string;
	testedWithChopin: boolean;
}

/** One value for every system, or one for each of them. */
export type PerSystem<T> = T | { linux: T; macos: T; windows: T };

/**
 * A setup a deployment offers on the Machines page before the built-in agents, from the server's
 * CHOPIN_SETUP_AGENTS: its install steps (shell lines, shown as they are) and the command that
 * sets up a machine, a template whose `{key}`, `{name}` and `{origin}` are filled in, quoted for
 * the shell. `keyless`, without `{key}`, sets up the computer in front of you; without it the
 * entry is offered only for a server. `default` preselects it for someone who has picked nothing.
 */
export type SetupAgent = {
	id: string;
	name: string;
	install: PerSystem<string[]>;
	command: PerSystem<string>;
	keyless?: PerSystem<string>;
	default?: boolean;
};

/** The value of `value` for `system`. */
export function forSystem<T>(
	value: PerSystem<T>,
	system: "linux" | "macos" | "windows",
): T {
	return value && typeof value === "object" && !Array.isArray(value) && "linux" in value
		? value[system]
		: value as T;
}

export const AGENTS: readonly CodingAgent[] = [
	{
		id: "copilot",
		// verify:agents runs it on Node.js 20 too, but GitHub documents 22 as the minimum.
		node: "22",
		name: "GitHub Copilot CLI",
		install: [["npm", "install", "-g", "@github/copilot"]],
		signIn: { command: ["copilot", "login"] },
		image: ["@github/copilot@1.0.114"],
		acp: ["copilot", "--acp", "--allow-all"],
		env: [],
		unattended: true,
		docs: "https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server",
		testedWithChopin: true,
	},
	{
		id: "atomic",
		node: "20",
		name: "Atomic",
		install: [
			{
				sh: "curl -fsSL https://raw.githubusercontent.com/bastani-inc/atomic/main/install.sh | sh",
				powershell:
					"irm https://raw.githubusercontent.com/bastani-inc/atomic/main/install.ps1 | iex",
			},
			["npm", "install", "-g", "@bastani/atomic-acp"],
		],
		signIn: { command: ["atomic"], afterward: "sign in with /login, then quit" },
		image: ["atomic@0.10.27", "@bastani/atomic-acp@0.0.25"],
		imageInstall: [
			'curl -fsSL https://raw.githubusercontent.com/bastani-inc/atomic/main/install.sh | ATOMIC_INSTALL_DIR="$npm_config_prefix/atomic" ATOMIC_BIN_DIR="$npm_config_prefix/bin" sh -s -- --ref 0.10.27',
			'ln -sfn ../atomic/current/atomic "$npm_config_prefix/bin/atomic"',
			"npm install -g @bastani/atomic-acp@0.0.25",
		],
		imageInstallWindows: ["npm install -g '@bastani/atomic@0.10.27' '@bastani/atomic-acp@0.0.25'"],
		imagePrograms: ["atomic"],
		acp: ["atomic-acp"],
		// atomic-acp passes the arguments after its own -- to every Atomic it starts.
		passthrough: ["--"],
		// Atomic asks no permission for its tools; this ends its questions at once instead of waiting.
		env: ["ATOMIC_ACP_HEADLESS=1"],
		unattended: true,
		docs: "https://github.com/bastani-inc/atomic-acp",
		testedWithChopin: true,
	},
];

export const DEFAULT_AGENT = AGENTS[0]!;

/** The agent's ACP command with `extra` arguments, after its passthrough separator if it has one. */
export function acpCommand(agent: CodingAgent, extra: readonly string[]): string[] {
	return extra.length ? [...agent.acp, ...agent.passthrough ?? [], ...extra] : [...agent.acp];
}

/** The major version of a Node.js version like `22.19` or `v22.19.0`. */
export function nodeMajor(version: string): number {
	return Number(version.replace(/^v/, "").split(".")[0]);
}

/** Whether Node.js `version` (as `node --version` prints it) is older than `minimum`. */
export function nodeOlder(version: string, minimum: string): boolean {
	let have = version.replace(/^v/, "").split(".").map(Number);
	let need = minimum.split(".").map(Number);
	for (let index = 0; index < need.length; index++) {
		if ((have[index] ?? 0) !== need[index]) return (have[index] ?? 0) < need[index]!;
	}
	return false;
}

/** The agent with this id, or the default for an id no longer offered. */
export function findAgent(id: string | null | undefined): CodingAgent {
	return AGENTS.find(agent => agent.id === id) ?? DEFAULT_AGENT;
}
