import { appIdFor } from "./windows-session";
import { windowsCommand, windowsSetupReport } from "./windows-setup";
import { endWhole, setExitCode } from "./exit";
import { appendFileSync, existsSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { basename, isAbsolute, resolve } from "node:path";
import { acpCommand, AGENTS } from "@chopin/protocol/agents";
import { checkAgent, failureWords } from "./acp";
import { HOSTED_SERVICES, RELAY_GIT, withoutRelayGit } from "./hosted-services";
import { sweepGitFolders } from "./git-host";
import { withoutGitHub } from "./github-token";
import type { AgentInfo } from "./acp";
import { ConnectorStopped, serveWork } from "./connection";
import { remote, reportOnRequests } from "./mcp";
import { runsGuestLaunches, sweepGuests } from "./guests";
import { checkCapabilities, checkPoolSize, machineCapabilities, poolSize } from "./capabilities";
import { parseArgs, UsageError } from "./args";
import {
	connectorMessage,
	forget,
	IMAGE_REQUEST_MS,
	machineHelperKeyPending,
	machinePairedWithoutHelper,
	machineToken,
	machineTokenToUse,
	pair,
	pairedServers,
	pairingFailure,
	poolKey,
	register,
	registerPendingImageKey,
	reportAgent,
	reportCapability,
	runAgentsIn,
	secureState,
	SELF,
	snapshotPairingEnabled,
	type StateAccess,
	untrustedHelperError,
	vmIdentity,
	watchState,
} from "./machine";
import { createOutput } from "./output";
import { commandWords, dispatchedPlanners } from "./planner";
import {
	engineReadsKeyFiles,
	type HostSnapshotPaths,
	hostSnapshotPaths,
	keysInMemory,
	snapshotKeyFolder,
	trustedHelper,
} from "./snapshot-engine";
import { launchGate } from "./launch-gate";
import { CONNECTOR_STOPPING, runWork } from "./run";
import {
	type CachedAgent,
	configFile,
	type ConnectSettings,
	type PoolImage,
	type PreparedPool,
	readConfig,
	updateConfig,
} from "./config";
import {
	CONNECT_FIRST,
	installService,
	logPath,
	onStopRequest,
	programAt,
	refuseUnderTest,
	ServiceError,
	type ServiceHost,
	stablePath,
	systemHost,
} from "./service";
import { collectStatus, formatStatus, type ServerSource } from "./status";
import { checkouts as machineCheckouts } from "./checkouts";
import { VERSION } from "./version";
import { MXC_RELEASE } from "./windows-mxc";
import { installInputs } from "./images";
import {
	checkFolder,
	machineReport,
	MachineUnsupported,
	requireSupport,
	type Sandbox,
	systemSupportHost,
} from "./sandbox";
import { machineRecipes, openMachineSandbox } from "./machine-sandbox";
import { imageSizeBytes, poolBaseBuilder } from "./base-builder";
import type { builderBlueprint } from "./builder-blueprint";
import { guestSizeArgument, poolGuests } from "./guest-vms";
import type { SupportHost } from "./launch-spec";
import { machineStores, provideMachineStore, storeReport } from "./machine-store";
import type { MachineStoreOutcome } from "./machine-store";
import {
	allowedHosts,
	HOST_NAME,
	loopbackName,
	type SandboxSettings,
	validHostEntry,
} from "./sandbox-policy";
import {
	CONNECTOR_CAPABILITIES_HEADER,
	CONNECTOR_GUESTS_HEADER,
	CONNECTOR_POOL_HEADER,
	CONNECTOR_SNAPSHOT_KEYS_HEADER,
	runsAgentsApart,
	sandboxLabel,
} from "@chopin/protocol/connector";
import {
	capRefusal,
	hostSize,
	keepLimits,
	machineCap,
	type ResourcePool,
	resourcePool,
	resourcesWords,
	savedLimits,
	sharesWords,
} from "./resources";
import {
	buildsAtOnceRecord,
	connectors,
	lockWorkspace,
	startFailures,
	stateDirectory,
	waitingLaunches,
} from "./workspace";
import { background } from "./background";
import { errorLine, redacted, shownText } from "./terminal-text";
import { pinOom, PoolImageReplacement } from "./pool-image-helper";

const DEFAULT_URL = "https://chopin.githubnext.com";

function origin(value: string) {
	let url = new URL(value);
	if (
		url.username || url.password || url.search || url.hash || url.pathname !== "/"
		|| url.protocol !== "https:"
			&& !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
	) {
		throw new Error("CHOPIN_URL must be an HTTPS origin (HTTP is allowed on loopback).");
	}
	return url.origin;
}

/** CHOPIN_URL, else the server `chopin connect` saved, else Chopin's own. */
async function chosenServer(): Promise<{ origin: string; source: ServerSource }> {
	if (process.env.CHOPIN_URL) {
		return { origin: origin(process.env.CHOPIN_URL), source: "CHOPIN_URL" };
	}
	let stored = (await readConfig(stateDirectory())).connect?.server;
	return stored
		? { origin: origin(stored), source: "config" }
		: { origin: DEFAULT_URL, source: "default" };
}

async function server() {
	return (await chosenServer()).origin;
}

/**
 * What stands in for this machine in tests: its service manager and installed chopin, how the
 * support check reads it, and its sandboxes, for tests of what the connector does around agents. A
 * `chopin` never has any of them: it reads the machine itself and starts its own sandboxes.
 */
export type Injected = {
	host?: ServiceHost;
	executable?: string;
	support?: SupportHost;
	/** What tools the agents' sandboxes need, which a stand-in has without building any. */
	recipes?: typeof machineRecipes;
	openSandbox?: typeof openMachineSandbox;
	/** What stands in for Windows' access to the state folder (`StateAccess`). */
	state?: StateAccess;
	/** Where its work's repositories come from, which a stand-in clones from no GitHub. */
	checkouts?: typeof machineCheckouts;
	/** What holds its agents to the machine's limits together, which a stand-in reads from no cgroup. */
	cap?: typeof machineCap;
	/**
	 * Whether the image helper's socket is one only root could have placed (`trustedHelper`), which a
	 * stand-in answers for a socket a test made as the test's own user.
	 */
	trustHelper?: (socket: string) => boolean;
	/**
	 * What checks the host's blueprint runner for base builds (`builderBlueprint`), which a stand-in
	 * answers for one a test made as the test's own user.
	 */
	builderBlueprint?: typeof builderBlueprint;
};

/**
 * The state folder, made private and what it keeps checked (`secureState`), which every command
 * does before it reads or writes anything there, config.json and the log included.
 */
async function securedState(injected: Injected) {
	let directory = stateDirectory();
	await secureState(directory, injected.state);
	return directory;
}

/** `status`'s words, refused when they alone are wrong. */
function statusArguments(args: string[]) {
	let parsed = parseArgs(args, { flags: ["json"] });
	if (parsed.positional.length || parsed.rest) {
		throw new UsageError(`${SELF} status takes only --json.`);
	}
	return parsed;
}

/** `status [--json]`: this machine's chopin, pairing, connectors, service and log. */
async function statusCommand(args: string[], injected: Injected = {}) {
	let parsed = statusArguments(args);
	let directory = stateDirectory();
	let chosen = await chosenServer();
	let report = await collectStatus({
		directory,
		server: chosen.origin,
		source: chosen.source,
		host: injected.host ?? systemHost(),
		sandbox: machineReport(injected.support),
		...process.platform === "win32" ? { windows: windowsSetupReport } : {},
	});
	if (parsed.flags.has("json")) console.log(JSON.stringify(report, null, 2));
	else createOutput().say(...formatStatus(report));
}

/**
 * Under Task Scheduler nothing collects output, so the Windows service appends it to its log. Each write is done once
 * appended, and says so to its callback, as a stream's does, so whatever waits for output to be flushed (`endWhole`)
 * goes on.
 */
export function appendOutput(path: string) {
	let write = (
		chunk: string | Uint8Array,
		encoding?: BufferEncoding | ((error?: Error | null) => void),
		done?: (error?: Error | null) => void,
	) => {
		try {
			appendFileSync(path, chunk);
		} catch { /* A full or vanished log must not stop the connector. */ }
		let callback = typeof encoding === "function" ? encoding : done;
		callback?.(null);
		return true;
	};
	process.stdout.write = write as typeof process.stdout.write;
	process.stderr.write = write as typeof process.stderr.write;
}

/**
 * `--attest <audience>`, which pairs a pool machine with its Azure VM's attested identity rather
 * than a pool pairing key, never beside a key in CHOPIN_POOL_KEY.
 */
function attestedAs(audience: string | undefined) {
	if (audience === undefined) return undefined;
	if (process.env.CHOPIN_POOL_KEY) {
		delete process.env.CHOPIN_POOL_KEY;
		throw new UsageError(
			"--attest pairs with this VM's identity, and CHOPIN_POOL_KEY with a pool pairing key: give "
				+ "one of them.",
		);
	}
	return audience;
}

/**
 * `--attest-client-id <client ID>`: the user-assigned identity `--attest` asks the metadata
 * service for, by its client ID, which a VM with more than one identity needs. Only with `--attest`.
 */
function attestingIdentity(attest: string | undefined, clientId: string | undefined) {
	if (clientId !== undefined && attest === undefined) {
		throw new UsageError(
			"--attest-client-id names the identity --attest pairs with; add --attest.",
		);
	}
	return clientId;
}

function sayStore(output: ReturnType<typeof createOutput>, outcome: MachineStoreOutcome) {
	let report = storeReport(outcome);
	if (!report) return;
	if (report.failed) output.error(report.line);
	else output.say(output.style.dim(report.line));
}

/**
 * `command` with its program, or the one behind `env`, by the full path this shell finds it at,
 * so the service runs that program whatever its own PATH finds. One this shell finds only through
 * a per-shell or temporary directory, as fnm's, is saved by its stable path, saying so; one with no
 * stable path is saved with a warning, as installing the service would refuse it.
 */
async function savedCommand(command: string[], base: string) {
	let at = programAt(command);
	let word = command[at]!;
	let found = /[\\/]/.test(word) ? resolve(base, word) : which(word);
	if (!found) return command;
	let host = systemHost();
	let seen = await stablePath(host.platform, host.env, found);
	if (seen && "fleeting" in seen) {
		createOutput().error(
			`${word} is ${found}, which lasts only as long as this shell, so --install-service will `
				+ "refuse it.",
		);
	} else if (seen) {
		createOutput().say(
			`Saved ${word} as ${seen.stable}, since ${found} lasts only as long as this shell.`,
		);
		found = seen.stable;
	}
	return [...command.slice(0, at), found, ...command.slice(at + 1)];
}

/** The PATH as it is now, which a process (or a test) may have changed since it started. */
function which(program: string) {
	return Bun.which(program, { PATH: process.env.PATH ?? "" });
}

/**
 * `--env KEY=VALUE` words as variables. Chopin sets CHOPIN_* itself and the service sets PATH, so
 * neither can be given.
 */
function environment(words: string[]) {
	let env: Record<string, string> = {};
	for (let word of words) {
		let at = word.indexOf("=");
		let key = at < 0 ? word : word.slice(0, at);
		if (at < 0 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
			throw new Error(`--env takes KEY=VALUE, with a KEY of letters, digits and _; not "${word}".`);
		}
		if (key.toUpperCase() === "PATH" || key.toUpperCase().startsWith("CHOPIN_")) {
			throw new Error(`--env can't set ${key}; chopin sets it.`);
		}
		env[key] = word.slice(at + 1);
	}
	return env;
}

/** The built-in agent `--agent` names, or a refusal listing the ids it may name. */
function builtInAgent(id: string) {
	let agent = AGENTS.find(item => item.id === id);
	if (agent) return agent;
	throw new UsageError(
		`There is no built-in agent ${id}. Use --agent with one of: `
			+ `${
				AGENTS.map(item => item.id).join(", ")
			}; or give any other ACP agent's command after --.`,
	);
}

/**
 * What `--sandbox-host` chooses: each a host (`host`, `*.host` or `host:port`) agents may reach
 * beyond the built-in list.
 */
function sandboxChoice(hosts: string[]): SandboxSettings {
	for (let host of hosts) {
		if (loopbackName(host.replace(/^\*\./, "").replace(/:\d+$/, ""))) {
			throw new Error(
				`--sandbox-host can't name a loopback such as "${host}", which in an agent's sandbox is its own. `
					+ `Allow a port of this machine's loopback as ${HOST_NAME}:<port>, the name a sandbox reaches it by.`,
			);
		}
		if (!validHostEntry(host)) {
			throw new Error(
				`--sandbox-host takes a host like example.com, *.example.com or example.com:8443; not "${host}".`,
			);
		}
	}
	return hosts.length ? { hosts } : {};
}

/** `--install-from <folder>` by its absolute path, which the service reads later; a folder there. */
function installFolder(value: string | undefined) {
	if (value === undefined) return undefined;
	let path = resolve(value);
	let folder = false;
	try {
		folder = statSync(path).isDirectory();
	} catch {}
	if (!folder) throw new Error(`--install-from ${value}: there is no folder at ${path}.`);
	return path;
}

/**
 * The hosts an earlier `chopin connect` saved, without what this release no longer has: whether a
 * process sandbox was required or turned off, and the folders a person's own machine shared with
 * its agents or hid from them.
 */
function sandboxSaved(saved: SandboxSettings | undefined): SandboxSettings {
	return saved?.hosts?.length ? { hosts: saved.hosts } : {};
}

/**
 * `connect`. `--service` marks the connector the installed service runs, which runs what install
 * copied. `--install-service` connects once, asking for no work or Planners, then installs the
 * service, which takes them; `injected` stands in for this machine's service manager and chopin in
 * tests.
 */
/**
 * What the operator is told of a connection the sandbox's proxy refused (see `proxyRoute`): how to
 * allow it, which for this machine's loopback is the port as a loopback entry; or, for a request for
 * the sandbox's own loopback, which nothing allows, where the sandbox reaches each loopback.
 */
export function refusalWords(host: string, port: number, why: string) {
	let entry = `${host}:${port}`;
	let name = host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
	if (why === "own loopback" || loopbackName(name)) {
		return `An agent's sandbox sent its proxy a request for ${entry}, the sandbox's own loopback, `
			+ "which the proxy never takes to this machine's. A sandbox reaches its own loopback without "
			+ `the proxy (NO_PROXY), and this machine's as ${HOST_NAME}.`;
	}
	let allowed = `${name === HOST_NAME ? HOST_NAME : name}${
		port === 443 || port === 80 ? "" : `:${port}`
	}`;
	if (!validHostEntry(allowed)) {
		return `An agent's sandbox was kept from reaching ${entry}, which --sandbox-host can't allow.`;
	}
	return `An agent's sandbox was kept from reaching ${entry}. To allow it, add --sandbox-host `
		+ `${allowed} where this machine's image is prepared (${SELF} init).`;
}

/** The settings a connect may be given, which a prepared image's boot is given none of. */
const SETTINGS_LISTS = [
	"env",
	"sandbox-host",
	"install",
	"planner-install",
	"planner-uses",
	"capability",
];
const SETTINGS_OPTIONS = [
	"planner-command",
	"agent",
	"install-from",
	"snapshot-root",
	"image-helper",
	"snapshot-image-size",
	"guest-size",
];

function sameStrings(left: readonly string[] | undefined, right: readonly string[] | undefined) {
	let a = left ?? [];
	let b = right ?? [];
	return a.length === b.length && a.every((value, index) => value === b[index]);
}

export function parsePlannerUses(
	values: readonly string[] | undefined,
	mode: "connect" | "init",
): string[] {
	if (!values?.length) return [];
	let accepted = [...HOSTED_SERVICES].join(", ");
	let seen = new Set<string>();
	for (let raw of values) {
		if (!raw.trim()) {
			throw new UsageError(
				`${SELF} ${mode} --planner-uses has an empty entry. Accepted: ${accepted}.`,
			);
		}
		if (!HOSTED_SERVICES.has(raw)) {
			let hint = raw.includes(",") ? " Give one service per --planner-uses." : "";
			throw new UsageError(
				`${SELF} ${mode} --planner-uses doesn't know ${
					shownText(JSON.stringify(raw))
				}. Accepted: ${accepted}.${hint}`,
			);
		}
		seen.add(raw);
	}
	let missing = withoutRelayGit(seen);
	if (missing) {
		throw new UsageError(
			`${SELF} ${mode} --planner-uses ${missing} requires --planner-uses ${RELAY_GIT}.`,
		);
	}
	return [...seen].sort();
}

export function agentBinaryFingerprint(command: string[], sandbox: Sandbox): string | undefined {
	let parts: string[] = [];
	if (sandbox.staged?.tools.length) parts.push(`tools:${sandbox.staged.tools.join(",")}`);
	let executable = command[programAt(command)] ?? "";
	if (executable) {
		let located = isAbsolute(executable) ? executable : Bun.which(executable) ?? undefined;
		if (located) {
			try {
				let info = statSync(located);
				parts.push(`bin:${located}:${info.size}:${Math.trunc(info.mtimeMs)}`);
			} catch {}
		}
	}
	if (!parts.length) return undefined;
	parts.push(`services:${[...HOSTED_SERVICES].sort().join(",")}`);
	return parts.join("|");
}

type ProbeOutcome =
	| { ok: true; uses: string[]; binary: string | undefined }
	| { ok: false; error: string; stale?: true };

/**
 * Tracks an agent's cached identity and hosted-service declarations keyed by the binary fingerprint
 * captured BEFORE spawning the probe. If the executable or staged tools change mid-probe, the stale
 * probe result is discarded (never stamped with the new fingerprint) and re-probed before any run
 * relies on it.
 */
export function createAgentUsesTracker(options: {
	command: string[];
	env: Record<string, string>;
	directory: string;
	program: string;
	sandbox: Sandbox;
	url: string;
	getToken: () => string | undefined;
	probe?: typeof checkAgent;
	report?: typeof reportAgent;
	fingerprint?: () => string | undefined;
}) {
	let { command, env, directory, program, sandbox, url, getToken } = options;
	let probe = options.probe ?? checkAgent;
	let report = options.report ?? reportAgent;
	let fingerprint = options.fingerprint ?? (() => agentBinaryFingerprint(command, sandbox));
	let latestAgent: CachedAgent | undefined;
	let confirmedProbe: { binary: string | undefined; uses: string[] } | undefined;
	let activeProbe: { binary: string | undefined; done: Promise<ProbeOutcome> } | undefined;

	let rememberAgent = async (
		agent: AgentInfo,
		token?: string,
		probedBinary?: string,
	) => {
		let current = fingerprint();
		// If the binary changed while the process ran, discard this reply rather than labelling
		// the old declaration with the new fingerprint.
		if (current !== probedBinary) return;
		let tag = probedBinary;
		let next: CachedAgent = { ...agent, ...(tag === undefined ? {} : { binary: tag }) };
		latestAgent = next;
		if (tag !== undefined) {
			confirmedProbe = { binary: tag, uses: next.uses ?? [] };
		}
		let before = (await readConfig(directory)).agents?.[program];
		let sameConfig = before?.name === next.name && before?.version === next.version
			&& sameStrings(before?.uses, next.uses) && before?.binary === next.binary;
		if (!sameConfig && fingerprint() === tag) {
			await updateConfig(directory, value => {
				value.agents = { ...value.agents, [program]: next };
			}).catch(() => {});
		}
		let sameReported = before?.name === agent.name && before?.version === agent.version;
		if (token && !sameReported) {
			await report(url, token, {
				name: agent.name,
				...(agent.version === undefined ? {} : { version: agent.version }),
			});
		}
	};

	let runProbe = (token: string | undefined, signal: AbortSignal): Promise<ProbeOutcome> => {
		let binary = fingerprint();
		let entry: { binary: string | undefined; done: Promise<ProbeOutcome> } | undefined;
		let done = (async (): Promise<ProbeOutcome> => {
			try {
				let probedUses: string[] | undefined;
				let failure = await probe(command, {
					cwd: checkFolder(directory),
					// In a sandbox, as a run's agent starts: with nothing of the machine's GitHub setup.
					env: withoutGitHub({ ...env }),
					timeoutMs: 30_000,
					signal,
					sandbox,
					onInfo: agent => {
						background("remember the agent", rememberAgent(agent, token, binary));
					},
					onUses: uses => {
						probedUses = uses;
						if (binary !== undefined && fingerprint() === binary) {
							confirmedProbe = { binary, uses };
						}
					},
				});
				if (failure) return { ok: false, error: failure.how };
				if (fingerprint() !== binary) {
					if (confirmedProbe && confirmedProbe.binary === binary) confirmedProbe = undefined;
					return { ok: false, stale: true, error: "agent binary changed during declaration probe" };
				}
				let uses = probedUses ?? [];
				if (binary !== undefined) confirmedProbe = { binary, uses };
				return { ok: true, uses, binary };
			} catch (error) {
				return {
					ok: false,
					error: error instanceof Error ? error.message : String(error),
				};
			} finally {
				if (activeProbe === entry) activeProbe = undefined;
			}
		})();
		entry = { binary, done };
		activeProbe = entry;
		return done;
	};

	let resolveUses = async (
		signal: AbortSignal,
		probeSignal: AbortSignal = signal,
	): Promise<readonly string[]> => {
		for (let attempt = 0; attempt < 3; attempt++) {
			let binary = fingerprint();
			// Never reuse any declaration cache when the binary fingerprint is unknown (`undefined`).
			if (binary !== undefined) {
				if (confirmedProbe && confirmedProbe.binary === binary) {
					return confirmedProbe.uses;
				}
				let cached = latestAgent ?? (await readConfig(directory)).agents?.[program];
				let afterRead = fingerprint();
				if (afterRead !== binary) {
					if (confirmedProbe && confirmedProbe.binary !== afterRead) confirmedProbe = undefined;
					continue;
				}
				if (
					cached && cached.binary === binary
					&& (cached.uses === undefined
						|| (Array.isArray(cached.uses)
							&& cached.uses.every(item => typeof item === "string")
							&& !withoutRelayGit(cached.uses)))
				) {
					return cached.uses ?? [];
				}
			}
			if (signal.aborted) throw signal.reason;
			let pending = binary !== undefined && activeProbe && activeProbe.binary === binary
				? activeProbe.done
				: runProbe(getToken(), probeSignal);
			let rejectOnAbort!: (reason: unknown) => void;
			let aborting = new Promise<never>((_resolve, reject) => {
				rejectOnAbort = reject;
			});
			let onAbort = () => rejectOnAbort(signal.reason);
			signal.addEventListener("abort", onAbort, { once: true });
			let outcome: ProbeOutcome;
			try {
				outcome = await Promise.race([pending, aborting]);
			} finally {
				signal.removeEventListener("abort", onAbort);
			}
			let after = fingerprint();
			if (after !== binary || (!outcome.ok && outcome.stale)) {
				if (confirmedProbe && confirmedProbe.binary !== after) confirmedProbe = undefined;
				continue;
			}
			if (!outcome.ok) {
				throw new Error(
					`Couldn't confirm which hosted services the agent declares (${outcome.error}).`,
				);
			}
			return outcome.uses;
		}
		throw new Error(
			"Couldn't confirm which hosted services the agent declares (agent binary kept changing during probe).",
		);
	};

	return {
		fingerprint,
		rememberAgent,
		recordConfirmed(binary: string | undefined, uses: string[]) {
			if (binary !== undefined && fingerprint() === binary) confirmedProbe = { binary, uses };
		},
		probeAgent(token: string, signal: AbortSignal) {
			background("ask the agent its name", runProbe(token, signal));
		},
		resolveUses,
	};
}

/**
 * `init` stages a pool machine's image: it takes nothing that pairs, names the machine or
 * installs a service, which its boot's `connect` does.
 */
function refusePrepareWith(parsed: ReturnType<typeof parseArgs>) {
	let refused = [
		...["install-service", "service"].filter(flag => parsed.flags.has(flag)),
		...["name", "attest", "attest-client-id", "pool-resource-id"].filter(option =>
			parsed.options.has(option)
		),
	];
	if (refused.length) {
		throw new UsageError(
			`${SELF} init pairs nothing and installs no service, so it takes no ${
				refused.map(name => `--${name}`).join(" or ")
			}: give it to ${SELF} connect at boot.`,
		);
	}
}

/**
 * A prepared image's boot runs on what `init` saved, and is given no settings of its own but
 * `--capability`: one image serves every pool size, so the size a machine was made for
 * (`size:<cores>`) comes as it boots.
 */
function refusePreparedWith(parsed: ReturnType<typeof parseArgs>) {
	let given = [
		...SETTINGS_LISTS.filter(name => name !== "capability" && parsed.lists.has(name)).map(name =>
			`--${name}`
		),
		...SETTINGS_OPTIONS.filter(name => parsed.options.has(name)).map(name => `--${name}`),
		...parsed.rest ? ["an agent command"] : [],
	];
	if (given.length) {
		throw new UsageError(
			`This pool machine was prepared for its image and runs on the settings saved then, so it takes no ${
				given.join(" or ")
			}. Make the image again with ${SELF} init to change them.`,
		);
	}
}

/**
 * Refuses to start a prepared image's machine whose staged files aren't the ones `init`
 * recorded: another chopin, or a different `--install-from` folder. Nothing is paired.
 */
async function checkPrepared(record: PreparedPool, installFrom: string | undefined) {
	let again = `Make the image again with ${SELF} init.`;
	if (record.version !== VERSION) {
		throw new Error(
			`This pool machine's image was prepared by chopin ${record.version}, and this is chopin ${VERSION}, so nothing started. ${again}`,
		);
	}
	if (record.installFrom !== undefined || installFrom !== undefined) {
		let now = installFrom === undefined
			? undefined
			: await installInputs(installFrom).catch(() => undefined);
		if (now !== record.installFrom) {
			throw new Error(
				`${
					installFrom ?? "The --install-from folder"
				} isn't what it was when this pool machine's image was prepared, so nothing started. ${again}`,
			);
		}
	}
}

/**
 * `--snapshot-root`, `--image-helper`, `--snapshot-image-size` and `--guest-size`, the snapshot tools
 * and guest machines of a Linux pool image, as `init` or a connect saves them; refused from their
 * words alone when they can't be used: a path that isn't absolute, a size the engine or a guest can't
 * use, or one without what it needs.
 */
function poolImageArguments(parsed: ReturnType<typeof parseArgs>): PoolImage | undefined {
	let snapshotRoot = parsed.options.get("snapshot-root");
	let imageHelper = parsed.options.get("image-helper");
	let size = parsed.options.get("snapshot-image-size");
	let guest = parsed.options.get("guest-size");
	for (let [option, path] of [["snapshot-root", snapshotRoot], ["image-helper", imageHelper]]) {
		if (path !== undefined && !isAbsolute(path)) {
			throw new UsageError(
				`--${option} takes an absolute path, such as ${
					option === "snapshot-root" ? "/var/lib/chopin-snapshots" : "/run/chopin-images.sock"
				}.`,
			);
		}
	}
	if (snapshotRoot !== undefined && imageHelper === undefined) {
		throw new UsageError(
			"--snapshot-root needs --image-helper SOCKET: the image helper mounts the snapshot images.",
		);
	}
	if (size !== undefined && snapshotRoot === undefined) {
		throw new UsageError(
			"--snapshot-image-size sizes the base images built under --snapshot-root DIRECTORY, and none is given.",
		);
	}
	let snapshotImageBytes = size === undefined ? undefined : imageSizeBytes(size);
	if (size !== undefined && snapshotImageBytes === undefined) {
		throw new UsageError(
			"--snapshot-image-size takes whole bytes or whole GiB, such as 64GiB: at least 1 GiB, in whole 4096-byte blocks.",
		);
	}
	let guestSize = guest === undefined ? undefined : guestSizeArgument(guest);
	if (guest !== undefined && !guestSize) {
		throw new UsageError(
			"--guest-size takes CPUS:MEMORY_MIB in whole numbers, such as 4:8192: each guest machine's CPUs and memory in MiB.",
		);
	}
	// Guest machines build the bases a host would, so they need the snapshot disk the host's would.
	if (guest !== undefined && snapshotRoot === undefined) {
		throw new UsageError(
			"--guest-size builds bases in guest machines under --snapshot-root DIRECTORY, and none is given.",
		);
	}
	if (!snapshotRoot && !imageHelper) return undefined;
	return {
		...snapshotRoot ? { snapshotRoot } : {},
		...imageHelper ? { imageHelper } : {},
		...snapshotImageBytes ? { snapshotImageBytes } : {},
		...guestSize ? { guestSize } : {},
	};
}

/**
 * What `init` or `connect` is given, refused here when its words alone are wrong, before the state
 * folder is touched: an option it doesn't take, a word before `--`, a built-in agent there is none
 * of, and for `init`, what only a boot's `connect` takes.
 */
function connectArguments(args: string[], mode: "connect" | "init") {
	let parsed = parseArgs(args, {
		flags: ["service", "install-service"],
		options: [
			"planner-command",
			"name",
			"agent",
			"install-from",
			"attest",
			"attest-client-id",
			"pool-resource-id",
			"snapshot-root",
			"image-helper",
			"snapshot-image-size",
			"guest-size",
		],
		lists: ["env", "sandbox-host", "install", "planner-install", "planner-uses", "capability"],
	});
	poolImageArguments(parsed);
	// A pool machine's connect takes no checkout: every launch clones its own repository.
	if (parsed.positional.length) {
		throw new UsageError(
			`${SELF} ${mode} takes no ${
				shownText(JSON.stringify(parsed.positional[0]))
			} before --. ${NAME_AN_AGENT}`,
		);
	}
	if (mode === "init") {
		refusePrepareWith(parsed);
		// One image serves every pool size: the size comes as each machine boots.
		if (parsed.lists.get("capability")?.some(label => label.startsWith("size:"))) {
			throw new UsageError(
				`${SELF} init takes no --capability size:CORES, as one image serves every size: give it to ${SELF} connect at boot.`,
			);
		}
		// What init stages comes only from its own words, never from settings saved before.
		if (!parsed.options.has("agent") && !parsed.rest?.length) {
			throw new UsageError(`${SELF} init needs an agent. ${NAME_AN_AGENT}`);
		}
		if (
			parsed.options.has("install-from") && !parsed.lists.has("install")
			&& !parsed.lists.has("planner-install")
		) {
			throw new UsageError(INSTALL_FROM_ALONE);
		}
	}
	let agent = parsed.options.get("agent");
	if (agent !== undefined) builtInAgent(agent);
	let planner = parsed.options.get("planner-command");
	if (planner !== undefined && commandWords(planner).some(word => !word)) {
		throw new UsageError(`${SELF} ${mode} --planner-command has an empty word.`);
	}
	let plannerUses = parsePlannerUses(parsed.lists.get("planner-uses"), mode);
	if (mode === "init" && plannerUses.length && planner === undefined) {
		throw new UsageError(`${SELF} init --planner-uses requires --planner-command.`);
	}
	if (mode === "connect") {
		let service = parsed.flags.has("service");
		// Its own word alone: anything beside it, --service again included, is another argument.
		if (service && args.length !== 1) {
			throw new UsageError(
				`${SELF} connect --service takes no other arguments; it runs what --install-service saved.`,
			);
		}
		if (!service) {
			attestingIdentity(
				attestedAs(parsed.options.get("attest")),
				parsed.options.get("attest-client-id"),
			);
		}
		// Settings come from config.json, a service's or a prepared image's: with none here, the service
		// has nothing to run, and a connect's agent comes from its own words.
		if (!existsSync(configFile(stateDirectory()))) {
			if (service) throw new Error(CONNECT_FIRST);
			// Its agent's command: a built-in one or the words after --, none of them empty.
			let words = parsed.rest ?? [];
			if (agent === undefined && !words.length || words.some(word => !word)) {
				throw new UsageError(`${SELF} connect needs an agent. ${NAME_AN_AGENT}`);
			}
		}
	}
	return parsed;
}

/**
 * `chopin connect`, which pairs this machine and runs Chopin's work; or, with `mode` "init",
 * `chopin init`, which stages a pool machine's image with the same settings and pairs nothing.
 */
/** The pool image's snapshot tools for its base builds, none where they aren't usable. */
function baseSnapshotTools(image: PoolImage | undefined) {
	try {
		return hostSnapshotPaths(image);
	} catch {
		return undefined;
	}
}

export async function connect(
	args: string[],
	injected: Injected = {},
	mode: "connect" | "init" = "connect",
) {
	let parsed = connectArguments(args, mode);
	let service = parsed.flags.has("service");
	let directory = stateDirectory();
	let config = await readConfig(directory);
	let saved = service ? config.service?.settings : undefined;
	/**
	 * `init`, as a pool machine's image is made: everything connect would fetch or build is staged,
	 * with the settings given, and nothing is paired or installed (see `preparedRecord`).
	 */
	let preparing = mode === "init";
	/**
	 * The settings a prepared image's boot runs on (`connect --attest … --install-service`, given
	 * no settings of its own): what `init` saved. A boot given settings is refused, so the image
	 * stays the one place they come from.
	 */
	let prepared = !service && !preparing && config.connect?.prepared ? config.connect : undefined;
	if (prepared) refusePreparedWith(parsed);
	let given = saved ?? prepared;
	if (service && !saved) throw new Error(CONNECT_FIRST);
	/** `--capability`: what this machine has that a launch may need, besides its OS and architecture. */
	let capabilities = prepared
		// A prepared image's labels, and those its boot adds: the size it was made for.
		? checkCapabilities([
			...new Set([...prepared.capabilities ?? [], ...parsed.lists.get("capability") ?? []]),
		])
		: given?.capabilities ?? checkCapabilities(parsed.lists.get("capability") ?? []);
	/** `--attest`: the audience its VM's attested identity pairs it into the pool for, kept for status. */
	let attest = saved ? saved.attest : attestedAs(parsed.options.get("attest"));
	/**
	 * Pairs it with that identity, once: only a connect given `--attest` does, as a VM's first boot
	 * runs it, never the service nor a machine Chopin revoked or retired, which stays stopped.
	 */
	let attestPairing = saved ? undefined : attest;
	let attestClientId = saved
		? undefined
		: attestingIdentity(attest, parsed.options.get("attest-client-id"));
	// The pool pairing key pairs once, and is never saved or handed on.
	let poolPairing = !attest && process.env.CHOPIN_POOL_KEY ? poolKey() : undefined;
	delete process.env.CHOPIN_POOL_KEY;
	/** The machine's name in Chopin, used only if this connect pairs it. */
	let name = parsed.options.get("name");
	let installing = parsed.flags.has("install-service");
	let executable = injected.executable ?? installedChopin();
	if (installing && !executable) throw new ServiceError(NOT_INSTALLED);
	/** Set once connected under --install-service, which then stops to install. */
	let install = false;
	/** `--agent <id>`: a built-in agent, whose command takes what follows `--` as extra arguments. */
	let agentId = given ? given.agent : parsed.options.get("agent");
	let builtIn = !given && agentId !== undefined ? builtInAgent(agentId) : undefined;
	let command = given?.command
		?? (builtIn ? acpCommand(builtIn, parsed.rest ?? []) : parsed.rest)
		?? [];
	/**
	 * Saved settings no chopin wrote, as a config.json edited by hand: what can't run, where it is,
	 * and the command that saves it again.
	 */
	let unusable = (what: string) =>
		new Error(
			`The ${what} saved in ${configFile(directory)} can't run: it has no words, or an empty one. ${
				!service
					? `Make the image again with ${SELF} init, which saves it.`
					// A service on an image runs the image's settings: its boot command saves them again.
					: config.connect?.prepared
					? `Run ${SELF} connect --capability size:CORES --install-service again with this machine's size, as its boot did, which saves it from the image's settings.`
					: `Run ${SELF} connect again with the agent and options this machine runs and --install-service, as ${SELF} connect --agent atomic --capability size:8 --install-service, which saves it.`
			}`,
		);
	if (
		!Array.isArray(command) || !command.length
		|| command.some(item => typeof item !== "string" || !item)
	) {
		if (!given) {
			throw new UsageError(`${SELF} ${mode} needs an agent. ${NAME_AN_AGENT}`);
		}
		throw unusable("agent command");
	}
	let plannerLine = parsed.options.get("planner-command");
	let plannerCommand = given?.plannerCommand
		?? (plannerLine === undefined ? [] : commandWords(plannerLine));
	// A Planner command lets Chopin ask this machine to run the Planner of a document.
	if (
		!Array.isArray(plannerCommand) || plannerCommand.some(item => typeof item !== "string" || !item)
	) {
		throw unusable("Planner command");
	}
	let plannerUses = given
		? (given.plannerUses ?? [])
		: parsePlannerUses(parsed.lists.get("planner-uses"), mode);
	if (
		!Array.isArray(plannerUses)
		|| plannerUses.some(item => typeof item !== "string" || !HOSTED_SERVICES.has(item))
		|| withoutRelayGit(plannerUses)
	) {
		throw unusable("Planner services");
	}
	if (plannerUses.length && !plannerCommand.length) {
		throw new UsageError(`${SELF} ${mode} --planner-uses requires --planner-command.`);
	}
	// A built-in agent's own variables come first, so an --env for one of them wins. The operator's
	// `--env` reaches every launch.
	let env = given?.env ?? environment([...builtIn?.env ?? [], ...parsed.lists.get("env") ?? []]);
	let sandboxSettings: SandboxSettings = given
		? sandboxSaved(given.sandbox)
		: sandboxChoice(parsed.lists.get("sandbox-host") ?? []);
	let agentInstall = given?.install ?? parsed.lists.get("install");
	let plannerInstall = given?.plannerInstall ?? parsed.lists.get("planner-install");
	let installFrom = given ? given.installFrom : installFolder(parsed.options.get("install-from"));
	/** Where a Linux pool image keeps its snapshot tools and its image helper (`--snapshot-root` …). */
	let image = given ? given.image : poolImageArguments(parsed);
	let helper = image?.imageHelper;
	// What a prepared image staged is what this chopin finds, or nothing is paired.
	/**
	 * What `init` staged for the settings this runs on: a prepared image's boot, or the service it
	 * installed, which runs on the same. Either refuses to start when what is staged changed.
	 */
	let staged = (saved ?? prepared)?.prepared;
	if (staged) await checkPrepared(staged, installFrom);
	if (installFrom !== undefined && !agentInstall?.length && !plannerInstall?.length) {
		throw new UsageError(INSTALL_FROM_ALONE);
	}
	// What each agent's sandboxes run from, refused here, before anything is paired, when chopin
	// can't make tools of it.
	let recipes = (injected.recipes ?? machineRecipes)({
		command,
		plannerCommand,
		...(agentInstall ? { install: agentInstall } : {}),
		...(plannerInstall ? { plannerInstall } : {}),
		...(installFrom === undefined ? {} : { installFrom }),
	});
	if (service && process.platform === "win32") appendOutput(logPath("win32", directory));
	// The service runs on the server it was installed with. Any other connect takes CHOPIN_URL first,
	// then the server saved, a prepared image's included, then Chopin's own: one image serves any server.
	let url = saved?.server ?? await server();
	// A pool machine stays with the Chopin it paired with: one that would connect it to another is
	// refused, before anything is opened, and again under the connector's lock, before any request,
	// rather than pair it a second time.
	let stayWithPaired = async () => {
		if (preparing) return;
		let paired = await pairedServers(directory);
		if (paired.length && !paired.includes(url)) {
			let named = !saved && !!process.env.CHOPIN_URL;
			throw new Error(
				`This machine is paired with ${
					paired.join(" and ")
				}, and this connect would connect it to ${url}${
					named ? " (CHOPIN_URL)" : ""
				}. A pool machine stays with the Chopin it paired with: ${
					named ? `connect it to ${paired[0]} without CHOPIN_URL, or ` : ""
				}pair a new machine with ${url}.`,
			);
		}
	};
	await stayWithPaired();
	// A pool machine names the one size it was made for, whatever ran it: a connect or its service.
	// An image serves every size: `init` needs none, and its boot gives it.
	if (!preparing) checkPoolSize(capabilities);
	// The service runs what a terminal's connect saves, by the full paths this shell found.
	let saving = service ? { command, plannerCommand } : {
		command: await savedCommand(command, process.cwd()),
		plannerCommand: plannerCommand.length
			? await savedCommand(plannerCommand, process.cwd())
			: plannerCommand,
	};
	/** What `init` staged, kept with the settings it was staged for. */
	let preparedRecord = staged;
	let save = () =>
		updateConfig(directory, value => {
			value.connect = {
				server: url,
				...(agentId === undefined ? {} : { agent: agentId }),
				command: saving.command,
				plannerCommand: saving.plannerCommand,
				...(plannerUses.length ? { plannerUses } : {}),
				...(Object.keys(env).length ? { env } : {}),
				...(Object.keys(sandboxSettings).length ? { sandbox: sandboxSettings } : {}),
				...(agentInstall?.length ? { install: agentInstall } : {}),
				...(plannerInstall?.length ? { plannerInstall } : {}),
				...(installFrom === undefined ? {} : { installFrom }),
				pool: true as const,
				...(capabilities.length ? { capabilities } : {}),
				...(attest === undefined ? {} : { attest }),
				...(preparedRecord ? { prepared: preparedRecord } : {}),
				...(image ? { image } : {}),
			};
		});
	// A pool machine connects once, as it first boots: the service it installed then runs on, and a
	// connect beside it changes nothing.
	if (!service && (await connectors(directory)).some(item => item.service && item.running)) {
		throw new Error(
			"The chopin service is running on this machine, on the settings it was installed with, so "
				+ "nothing changed. A pool machine is connected once, as it first boots.",
		);
	}
	// Pairing, the helper key's registration, build OOM pinning and guest machines trust what answers
	// at the helper's socket, saved in config.json, which the pool user can change: only a socket root
	// could have placed is asked, and none is otherwise. A prepared pool image must also pair and run
	// when Chopin has snapshot images off for this OS (where the helper socket is stopped): then no
	// helper path is used, and fail closed if Chopin cannot be asked.
	let activeHelper: string | undefined = helper;
	let activeImage: PoolImage | undefined = image;
	let pairedWithoutHelper = false;
	if (!preparing && helper !== undefined) {
		if (await machinePairedWithoutHelper(directory, url)) {
			activeHelper = undefined;
			activeImage = undefined;
			pairedWithoutHelper = true;
		} else if (!(injected.trustHelper ?? trustedHelper)(helper)) {
			if (await machineHelperKeyPending(directory, url)) {
				throw untrustedHelperError(helper);
			}
			let snapshotsOn: boolean;
			try {
				snapshotsOn = await snapshotPairingEnabled(
					url,
					new AbortController().signal,
					IMAGE_REQUEST_MS,
				);
			} catch (error) {
				throw pairingFailure(error, url);
			}
			if (snapshotsOn) throw untrustedHelperError(helper);
			activeHelper = undefined;
			activeImage = undefined;
			pairedWithoutHelper = true;
		}
	}
	let program = basename(command[programAt(command)] ?? "");
	/** This connection's token, once it has registered, to tell Chopin about the agent later. */
	let connectionToken: string | undefined;
	let output = createOutput();
	if (prepared && url !== prepared.server) {
		output.say(
			`This image was prepared for ${prepared.server}, and CHOPIN_URL names ${url}: it connects to ${url}.`,
		);
	}
	/**
	 * Where every launch runs: a sandbox of its own. A machine that can't run one says why, tells
	 * Chopin when it is paired already, and pairs, connects and starts nothing. Each host its proxy
	 * refused is said once.
	 */
	let told = new Set<string>();
	let sandbox: Sandbox;
	let pool: ResourcePool;
	/** What more there is to say of why nothing holds the machine's agents together, if anything. */
	let uncapped: string | undefined;
	/** Stops what the machine's cap does in the background, as chopin stops. */
	let closeCap: (() => void) | undefined;
	/** Hears whether every launch has its own share of the pool change, once under way. */
	let sharesChanged: (() => void) | undefined;
	let release: (() => Promise<void>) | undefined;
	try {
		requireSupport(injected.support);
		// One connector runs for a base dir: it is the machine, serving every repository. It holds the
		// base dir before it opens the sandboxes, whose tools it keeps there.
		release = await lockWorkspace(directory, directory, {
			service,
			plannerCommand: plannerCommand.length > 0,
		});
		await stayWithPaired();
		sweepGitFolders(directory);
		// Its agents' pool: the limits its owner last saved in Chopin, kept for this start until Chopin
		// answers, held together by one cgroup where the machine can, or on Windows by the session
		// helper's jobs.
		let host = hostSize();
		let capFailed = (error: unknown) =>
			output.error(
				`chopin can no longer hold its agents to this machine's limits together (${
					errorLine(error)
				}).`,
			);
		let cap = (injected.cap ?? machineCap)(service, appIdFor(directory), {
			failed: capFailed,
			// Said as it changes, once the connector is under way (`sharesChanged` below).
			sharesChanged: () => sharesChanged?.(),
			// Where the pool image's helper runs, it pins each build's out-of-memory score, so nothing in
			// its sandbox can lower it.
			...activeHelper === undefined
				? {}
				: { pin: (pid: number, startTime: number) => pinOom(activeHelper, pid, startTime) },
		});
		if ("reason" in cap) uncapped = cap.detail;
		else closeCap = cap.close;
		let waiting = waitingLaunches(directory, directory);
		pool = resourcePool({
			host,
			saved: await savedLimits(directory, url),
			...("reason" in cap ? { uncapped: cap.reason } : { cap }),
			keep: saved => background("keep the limits Chopin saved", keepLimits(directory, url, saved)),
			waiting: launches => {
				background("record the launches waiting for room", waiting.record(launches));
			},
			failed: capFailed,
		});
		// As a pool machine's service, it holds every agent to the machine's limits, or takes no work.
		let refused = capRefusal({
			platform: process.platform,
			service,
			uncapped: pool.applied().uncapped,
			detail: uncapped,
		});
		if (refused) throw new MachineUnsupported(refused);
		sandbox = await (injected.openSandbox ?? openMachineSandbox)({
			directory,
			server: url,
			settings: sandboxSettings,
			pool,
			recipes,
			output,
			...(staged ? { prepared: true } : {}),
			...(injected.support ? { host: injected.support } : {}),
			refused(host, port, why) {
				let entry = `${host}:${port}`;
				if (told.has(entry)) return;
				told.add(entry);
				// The host and port are what an agent asked for.
				output.say(output.style.dim(`  ${shownText(refusalWords(host, port, why))}`));
			},
		});
		// What guest launches of a connector that died left goes before any work is taken: no later
		// launch may read it. Once the sandbox has ended what that connector left running (its
		// sandboxes, or Windows sessions holding the folders open), and lets go of what it kept of
		// each guest Planner's disk.
		await sweepGuests(directory, sandbox.forgetDisk?.bind(sandbox));
	} catch (error) {
		await release?.();
		if (error instanceof MachineUnsupported) {
			// `init` stages an image and asks Chopin nothing, even on a machine paired before.
			let paired = preparing ? undefined : await machineToken(directory, url);
			if (paired) await reportCapability(url, paired, error.support).catch(() => {});
			// The service would be started again at once, and tell Chopin again: it says so once and
			// waits to be stopped.
			if (service) {
				output.error(error.message);
				await new Promise(() => {});
			}
		}
		throw error;
	}
	if (preparing) {
		// Staged: the settings, with what was staged for them, and nothing paired or installed.
		preparedRecord = {
			version: VERSION,
			mxc: sandbox.staged?.mxc ?? { version: MXC_RELEASE.version, sha256: "" },
			tools: sandbox.staged?.tools ?? [],
			...installFrom === undefined ? {} : { installFrom: await installInputs(installFrom) },
		};
		try {
			await save();
		} finally {
			await sandbox.close();
			closeCap?.();
			await release?.();
		}
		output.say(
			`✓ Prepared this pool machine for its image: MXC ${preparedRecord.mxc.version}, its agents' tools and its settings for ${url}. Nothing was paired. At boot, ${SELF} connect --attest AUDIENCE --name MACHINE_NAME --capability size:CORES --install-service (or CHOPIN_POOL_KEY=PAIRING_KEY in place of --attest) pairs it and runs these settings.`,
		);
		return;
	}
	/**
	 * Keep the agent's name and version, as it answered ACP initialize, for the next connection to
	 * send; told to Chopin at once when this one is connected, as at its first job.
	 */
	let agentTracker = createAgentUsesTracker({
		command,
		env,
		directory,
		program,
		sandbox,
		url,
		getToken: () => connectionToken,
	});
	// The service's install checks its agent once connected; a machine about to pair checks first, so
	// a pairing key isn't spent on an agent that can't start or isn't signed in. One that fails lets
	// go of the sandboxes and the base dir before it says so.
	try {
		if (installing && !await machineToken(directory, url)) {
			let binary = agentTracker.fingerprint();
			let failed = await checkAgent(command, {
				cwd: checkFolder(directory),
				env: withoutGitHub({ ...env }),
				timeoutMs: 30_000,
				sandbox,
				onInfo: agent =>
					background("remember the agent", agentTracker.rememberAgent(agent, undefined, binary)),
				onUses: uses => {
					agentTracker.recordConfirmed(binary, uses);
				},
			});
			if (failed) {
				let secrets = Object.values(env);
				let masked = (text: string) => redacted(text, secrets);
				throw new Error(
					[
						`${command[programAt(command)]} didn't answer ACP initialize (${
							shownText(failed.how, { masked })
						}${
							failed.stderr ? `: ${failureWords(failed.stderr, masked)}` : ""
						}), so nothing was paired.`,
						"Check that it starts in its sandbox (with your --install commands, for an agent that "
						+ "isn't built in), then run this command again.",
					].join("\n"),
				);
			}
		}
	} catch (error) {
		closeCap?.();
		await sandbox.close();
		await release();
		throw error;
	}
	let failures = startFailures(directory, directory);
	let builds = buildsAtOnceRecord(directory, directory);
	/** How many builds run at once, and whether each launch has its own share of the pool. */
	let recordBuilds = () =>
		background(
			"record how many builds run at once",
			builds.record({ ...pool.builds(), ...pool.shares ? { shares: pool.shares() } : {} }),
		);
	sharesChanged = () => {
		recordBuilds();
		let shares = pool.shares?.();
		if (shares) output.say(output.style.dim(`…${sharesWords(shares, pool.applied().memoryMib)}`));
	};
	recordBuilds();
	/** How many runs are going now, so each run's terminal lines name it while others go too. */
	let going = 0;
	let checkouts = (injected.checkouts ?? machineCheckouts)();
	let abort = new AbortController();
	/**
	 * What failed that nothing caught, as in a timer's callback: chopin stops as when asked to, letting
	 * go of what it holds, and then says it, never ending at once with all of it held.
	 */
	let failed: { error: unknown } | undefined;
	let uncaught = (error: unknown) => {
		if (failed) console.error(errorLine(error));
		failed ??= { error };
		abort.abort(CONNECTOR_STOPPING);
	};
	/** Why it stopped, when another chopin found that others could change its state folder. */
	let untrusted: string | undefined;
	let unwatchState = watchState(directory, why => {
		untrusted = why;
		abort.abort(CONNECTOR_STOPPING);
	}, injected.state);
	// The first Ctrl-C reports running work as stopped, then disconnects; a second forces exit. A
	// stop otherwise, as its service stops or restarts, reports that the machine running it stopped.
	let stopAs = (why?: typeof CONNECTOR_STOPPING) => {
		if (abort.signal.aborted) process.exit(130);
		abort.abort(why);
		process.once("SIGINT", () => process.exit(130));
	};
	let stop = () => stopAs();
	let stopping = () => stopAs(CONNECTOR_STOPPING);
	process.once("SIGINT", stop);
	process.once("SIGTERM", stopping);
	// Task Scheduler ends a task without a signal, so installing the service again asks through a
	// file.
	let unwatch = service ? onStopRequest(directory, stopping) : () => {};
	let report = sandbox.report;
	/**
	 * Applies the limits and sizes Chopin answered with, saying so when what agents get changes, and
	 * whether it did.
	 */
	let limits = (saved: Parameters<ResourcePool["update"]>[0]) => {
		let shown = () => JSON.stringify([pool.limits(), pool.applied().sizes, pool.builds()]);
		let before = shown();
		pool.update(saved);
		if (shown() === before) return false;
		recordBuilds();
		output.say(
			output.style.dim(
				`… This machine's limits changed in Chopin, for agents started from now on. ${
					resourcesWords(pool, uncapped)
				}`,
			),
		);
		return true;
	};
	process.on("uncaughtException", uncaught);
	process.on("unhandledRejection", uncaught);
	/** Ends the settling of guest machines earlier starts left, once it began. */
	let stopGuests: (() => Promise<void>) | undefined;
	try {
		if (runsAgentsApart(report)) runAgentsIn(report);
		// Every request says this connector runs guest launches apart (see `guests.ts`) where its
		// sandbox does, what the machine has that a launch may need, and that it is a pool machine.
		let reported = machineCapabilities(capabilities).join(",");
		// The snapshot tools, once found below: each request also says whether this machine keeps
		// Chopin's keys in memory alone right then, so Chopin hands none where it doesn't.
		let snapshotPaths: HostSnapshotPaths | undefined;
		reportOnRequests(() => ({
			...pool.headers(),
			...runsGuestLaunches(report) ? { [CONNECTOR_GUESTS_HEADER]: "1" } : {},
			[CONNECTOR_CAPABILITIES_HEADER]: reported,
			[CONNECTOR_POOL_HEADER]: "1",
			...keysInMemory(snapshotPaths) ? { [CONNECTOR_SNAPSHOT_KEYS_HEADER]: "memory" } : {},
		}));
		// A machine paired once reconnects with its stored token; an unpaired one pairs first.
		let stored = await machineTokenToUse(url, directory, output, abort.signal);
		if (stored && name !== undefined) {
			output.say(
				`This machine is already paired with ${url}, so --name wasn't used: a machine keeps the name `
					+ "it paired with.",
			);
		}
		// A pool machine pairs only with its VM's attested identity or a pool pairing key.
		if (!stored && !attestPairing && !poolPairing) poolKey();
		let audience = attestPairing;
		let helperPath = activeHelper;
		// The snapshot tools its Planners use, or, with no Planner command, those its base builds use
		// (`poolBaseBuilder`, which says itself where they aren't usable): either way each request
		// says whether it keeps Chopin's keys in memory alone.
		let snapshotTools = installing || report.engine !== "mxc"
			? undefined
			: plannerCommand.length
			? hostSnapshotPaths(activeImage)
			: baseSnapshotTools(activeImage);
		// Where Chopin's keys are handed to the engine: a private folder in memory, emptied of what a
		// connector stopped part way left there.
		let keys = snapshotTools && snapshotKeyFolder(process.env, directory);
		let snapshot = snapshotTools && { ...snapshotTools, ...keys ? { keys } : {} };
		// Whether this machine keeps the keys in memory alone waits on its engine's own help, a few
		// seconds on a cold boot: asked before it connects, within the help's time limit, so its first
		// base build or key request doesn't say no only for want of that answer (Chopin refuses one
		// that doesn't say it). An answer not in by then is asked for again by the next request.
		if (snapshot && snapshot.keys) await engineReadsKeyFiles(snapshot.engine);
		snapshotPaths = snapshot || undefined;
		let machine = stored
			?? await pair({
				url,
				label: name || hostname(),
				directory,
				output,
				signal: abort.signal,
				...pairedWithoutHelper ? { withoutHelper: true } : {},
				...activeHelper === undefined && helper !== undefined ? { untrustedHelper: helper } : {},
				...poolPairing ? { pool: poolPairing } : {},
				...audience
					? {
						attestation: {
							legacy: () => vmIdentity(audience, { clientId: attestClientId }),
							helperPath,
							resourceId: parsed.options.get("pool-resource-id"),
						},
					}
					: {},
			});
		if (!machine) return;
		await registerPendingImageKey({
			url,
			directory,
			token: machine,
			helperPath,
			signal: abort.signal,
		});
		// A key or an attested identity pairs once.
		poolPairing = undefined;
		attestPairing = undefined;
		name = undefined;
		let store = await provideMachineStore({
			url,
			token: machine,
			directory,
			signal: abort.signal,
		});
		sayStore(output, store);
		if (store.state === "ready") sandbox.allow?.(store.store.host);
		// What a guest machine's own proxy lets it reach: the sandbox's list and the store's host.
		let guestHosts = allowedHosts(url, sandboxSettings.hosts);
		if (store.state === "ready") guestHosts.push(store.store.host);
		// A store this machine couldn't set up is asked for again as launches start (see `machineStores`).
		let machineStore = machineStores(
			store,
			() => provideMachineStore({ url, token: machine, directory, signal: abort.signal }),
			{
				ready: found => {
					sandbox.allow?.(found.host);
					if (!guestHosts.includes(found.host)) guestHosts.push(found.host);
					sayStore(output, { state: "ready", store: found });
				},
			},
		);
		// A Linux pool machine whose image sets guest machines opens them before it takes any work.
		let { guests, buildsOnHost, ready: guestsSettled, stop: endGuests } = !installing
				&& process.platform === "linux"
				&& capabilities.some(label => label.startsWith("image:"))
			? await poolGuests({
				guestSize: activeImage?.guestSize,
				snapshotRoot: activeImage?.snapshotRoot,
				directory,
				helper: helperPath,
				size: poolSize(capabilities) ?? pool.host.processors,
				limits: () => pool.limits(),
				log: { say: line => output.say(line), error: line => output.error(line) },
				signal: abort.signal,
				egress: {
					hosts: guestHosts,
					refused: (host, port, why) =>
						output.say(output.style.dim(`  ${shownText(refusalWords(host, port, why))}`)),
				},
			})
			: { buildsOnHost: true, ready: () => true, stop: () => Promise.resolve() };
		stopGuests = endGuests;
		// An image that meant its bases to be built in guest machines builds none on the host instead.
		let baseBuilder = !installing && (guests || buildsOnHost)
			? poolBaseBuilder({
				url,
				machine,
				image: activeImage,
				capabilities,
				sandbox,
				output,
				...guests ? { guests } : {},
				...keys ? { keys } : {},
				...injected.builderBlueprint ? { blueprint: injected.builderBlueprint } : {},
			})
			: undefined;
		// No base is built while a guest machine an earlier start left may still run.
		let claimBuilder = baseBuilder
			&& (async (signal: AbortSignal) => guestsSettled() ? baseBuilder(signal) : undefined);
		let announced = false;
		/** Chopin refused the machine token: what its launches left goes once they stopped. */
		let revoked = false;
		// Planner backends run beside the work loop with this machine token and stop with it, so
		// none outlives a revoked token and a machine paired again starts them with its new one.
		let planners = new AbortController();
		// The Planners Chopin asks for, each a launch of the document's requester; none for a connect
		// that only proves it reaches Chopin before the service takes over.
		let dispatched = plannerCommand.length && !installing
			? dispatchedPlanners({
				url,
				machine,
				command: plannerCommand,
				...(plannerUses.length ? { plannerUses } : {}),
				checkouts,
				directory,
				output,
				signal: AbortSignal.any([abort.signal, planners.signal]),
				failures,
				env,
				sandbox,
				machineStore,
				...(snapshot ? { snapshot } : {}),
				// How many Planner launches start at once, in the order they asked.
				gate: launchGate(),
			})
			: undefined;
		try {
			await serveWork({
				// Every connection registers anew with the machine token: a connection token lasts only
				// while the server runs, so after a restart Chopin refuses the old one for good.
				connect: async signal => {
					let registration = await register(
						url,
						machine,
						{ label: hostname(), checkouts: [] },
						signal,
						{
							service,
							// A connect that only proves it reaches Chopin runs no Planner, so says it has none.
							plannerCommand: !installing && plannerCommand.length > 0,
							agent: (await readConfig(directory)).agents?.[program],
							sandbox: report,
							...(machineStore.told() ? { storeProblem: machineStore.told()! } : {}),
							pool: true,
						},
					);
					connectionToken = registration.token;
					limits(registration.resources);
					let api = {
						...await remote(url, connectionToken, signal),
						...registration.takesHeld ? { takesHeld: true } : {},
					};
					// A connect that only proves it reaches Chopin leaves at once: its service's install checks
					// the agent instead.
					if (!installing) {
						agentTracker.probeAgent(connectionToken, AbortSignal.any([abort.signal, signal]));
					}
					if (!announced) {
						output.connected();
						output.say(output.style.dim(sandboxLabel(report)));
						output.say(output.style.dim(resourcesWords(pool, uncapped, { installing })));
						// Only a connect that got this far saves its settings, which the service runs.
						if (!service) await save();
						// It leaves once connected, asking for no work, then the service installs.
						if (installing) install = true;
					}
					announced = true;
					return api;
				},
				// A machine that can't run its sandboxes any more leaves, once its runs have ended.
				signal: AbortSignal.any([abort.signal, planners.signal]),
				output,
				connectOnly: installing,
				...(dispatched ? { planners: dispatched } : {}),
				...(claimBuilder ? { claimBuilder } : {}),
				limits,
				// Never into room a launch it couldn't end still holds.
				builds: () => Math.max(0, pool.builds().count - pool.held().builds),
				run: async (api, kind, claim) => {
					going++;
					try {
						let runBinary = agentTracker.fingerprint();
						return await runWork(api, kind, claim, {
							onAgent: agent =>
								background(
									"remember the agent",
									agentTracker.rememberAgent(agent, connectionToken, runBinary),
								),
							uses: runSignal => agentTracker.resolveUses(runSignal, abort.signal),
							checkouts,
							directory,
							command,
							url,
							signal: abort.signal,
							output,
							failures,
							env,
							machine,
							sandbox,
							machineStore,
							alongside: () => going > 1,
						});
					} finally {
						going--;
					}
				},
			});
		} catch (error) {
			if (!(error instanceof ConnectorStopped && error.reason === "revoked")) throw error;
			// Chopin no longer accepts the token, so it is forgotten. A pool machine revoked or retired
			// stays stopped, and never pairs itself again: only its first boot or an operator's key
			// pairs it.
			await forget(url, directory, machine);
			revoked = true;
			throw error;
		} finally {
			planners.abort();
			await dispatched?.stop();
			// What a revoked machine's launches left goes once none runs.
			if (revoked) {
				revoked = false;
				await sweepGuests(directory, sandbox.forgetDisk?.bind(sandbox));
			}
		}
	} catch (error) {
		if (!abort.signal.aborted) throw error;
	} finally {
		runAgentsIn(undefined);
		reportOnRequests();
		process.removeListener("SIGINT", stop);
		process.removeListener("SIGTERM", stopping);
		unwatch();
		unwatchState();
		closeCap?.();
		try {
			// What settles guest machines an earlier start left ends before the state folder is let go.
			await stopGuests?.();
			await sandbox.close();
			await release();
		} finally {
			process.removeListener("uncaughtException", uncaught);
			process.removeListener("unhandledRejection", uncaught);
		}
	}
	if (untrusted) throw new Error(untrusted);
	if (failed) throw failed.error;
	if (install) {
		await installCommand({
			host: injected.host,
			executable,
			support: injected.support,
			recipes: injected.recipes,
			openSandbox: injected.openSandbox,
		});
	}
}

const NOT_INSTALLED = "--install-service needs the installed chopin, not connector.js. "
	+ "Install it with install.sh or install.ps1 (see docs/chopin-cli.md), then run it from "
	+ "there.";

/** This chopin's path when it is the installed binary, which the service runs. */
function installedChopin() {
	return Bun.isStandaloneExecutable ? process.execPath : undefined;
}

/**
 * Installs what connect saved as this user's background service, once `connect --install-service`
 * has connected: it first starts the agent once, in a sandbox, as the service will start it.
 */
async function installCommand(options: {
	host?: ServiceHost | undefined;
	executable?: string | undefined;
	support?: SupportHost | undefined;
	recipes?: typeof machineRecipes | undefined;
	openSandbox?: typeof openMachineSandbox | undefined;
}) {
	let directory = stateDirectory();
	let host = options.host ?? systemHost();
	let output = createOutput();
	if (!options.executable) throw new ServiceError(NOT_INSTALLED);
	let saved = (await readConfig(directory)).connect;
	if (!saved?.server) throw new ServiceError(CONNECT_FIRST);
	// A Linux pool machine's check opens its MXC sandboxes in the state directory where a running
	// chopin's launches are: never beside one.
	if ((options.support ?? systemSupportHost()).platform === "linux") {
		let running = (await connectors(directory)).filter(item => item.running);
		if (running.length) {
			throw new ServiceError(
				`chopin is running on this pool machine (process ${
					running.map(item => item.pid).join(", ")
				}), and installing the service beside it would check its agents where its launches run. Nothing was installed.`,
			);
		}
	}
	// The connect that ran just now paired the machine with this server and connected to it.
	let url = saved.server;
	// A service on a machine that can't run its sandboxes would run nothing.
	requireSupport(options.support);
	// Every tool the saved settings need is built before the service is installed, so the service
	// starts at once and the first document's Planner with it, and the agent starts once, in a
	// sandbox, as the service will start it. It holds no base dir, so it removes nothing a running
	// service's launches left.
	let check = async (settings: ConnectSettings) => {
		// A prepared image's service builds nothing either, and runs on what was staged.
		if (settings.prepared) await checkPrepared(settings.prepared, settings.installFrom);
		let sandbox = await (options.openSandbox ?? openMachineSandbox)({
			directory,
			server: url,
			prune: false,
			...(options.support ? { host: options.support } : {}),
			settings: sandboxSaved(settings.sandbox),
			recipes: (options.recipes ?? machineRecipes)({
				command: settings.command,
				plannerCommand: settings.plannerCommand,
				...(settings.install ? { install: settings.install } : {}),
				...(settings.plannerInstall ? { plannerInstall: settings.plannerInstall } : {}),
				...(settings.installFrom ? { installFrom: settings.installFrom } : {}),
			}),
			output,
			...(settings.prepared ? { prepared: true } : {}),
		});
		try {
			return await checkAgent(settings.command, {
				cwd: checkFolder(directory),
				env: withoutGitHub({ ...settings.env }),
				timeoutMs: 30_000,
				sandbox,
			});
		} finally {
			await sandbox.close();
		}
	};
	let installed = await installService(host, { executable: options.executable, directory }, {
		check,
	});
	output.say(
		`${output.style.green("✓ Installed the chopin service")} (${installed.manager}). `
			+ `It connects this machine to ${url} as chopin connect last did.`,
		output.style.dim(`  Definition: ${installed.definition}`),
		output.style.dim(`  Log: ${installed.log}`),
		...installed.notes.map(note => output.style.dim(`  ${note}`)),
	);
}

/** `--install-from` given with no command to read it. */
const INSTALL_FROM_ALONE =
	"--install-from names a folder for the commands of --install and --planner-install to read, "
	+ "and neither is given.";

/** What a usage error ends with: where every command and option is described. */
const HELP_HINT = `Run \`${SELF} help\` for every command and option.`;

/** How `connect` is told which agent runs its launches. */
const NAME_AN_AGENT = `Name a built-in agent with ${
	AGENTS.map(agent => `--agent ${agent.id}`).join(" or ")
}, or put an Agent Client Protocol (ACP) agent's command after --.`;

const HELP = [
	`Usage: ${SELF} <command>`,
	"",
	"Runs this machine in Chopin's pool, isolating each launch in its own sandbox.",
	"",
	"Each launch clones its repository with a scoped GitHub App token into a private",
	"folder and deletes it at exit. Linux uses a Microsoft eXecution Container (MXC)",
	"sandbox; Windows uses an MXC isolation session.",
	"",
	"Commands:",
	"  init [OPTIONS] [--agent AGENT_ID [-- ARG...] | -- ACP_COMMAND...]",
	"      Stages this pool machine's image: installs MXC, checks that launches run",
	"      isolated, builds the agents' tools, and saves the settings connect runs",
	"      at boot. Pairs nothing, installs no service, and contacts no server.",
	"  connect [OPTIONS] [--agent AGENT_ID [-- ARG...] | -- ACP_COMMAND...]",
	"      Pairs this machine into Chopin's pool if needed and runs Agent Client",
	"      Protocol (ACP) launches placed on it. On a machine init staged, pass",
	"      only the connect-only options and --capability size:CORES.",
	"  status [--json]",
	"      Shows chopin version, server URL, pairing state, sandbox support, active",
	"      connector, recent startup failures, service status, and log path. If",
	"      --json is set, prints JSON.",
	"  windows setup --for LOCAL_USER",
	"      Runs one-time elevated Windows setup (administrator shell or SYSTEM) for",
	"      LOCAL_USER (a non-administrator local user): installs the session helper",
	"      and checkout projection, turns on Host Networking Service",
	"      (Containers-HNS) and Projected File System (Client-ProjFS), and refuses",
	"      NT LAN Manager (NTLM) sign-ins to file shares. Re-running repairs or",
	"      finishes setup.",
	"  version, -v, --version",
	"      Prints the chopin version.",
	"  help, -h, --help",
	"      Prints this help text. --help or -h after a command prints that",
	"      command's own help.",
	"",
	"Options for init and connect:",
	`  --agent AGENT_ID              Built-in agent recipe (${
		AGENTS.map(agent => agent.id).join(", ")
	}). Pass`,
	"                                extra arguments after --, or omit --agent and",
	"                                pass a custom ACP command after --.",
	"  --capability size:CORES       Pool machine size in CPU cores (positive",
	"                                integer). Required once by connect; init takes",
	"                                none, as one image serves every size.",
	"  --capability LABEL            Repeatable. Extra machine capability (for",
	"                                example, tool:cuda). chopin adds OS and",
	"                                architecture labels (such as os:linux or",
	"                                os:windows, and arch:x64) automatically and",
	"                                refuses os:* or arch:* here.",
	"  --planner-command COMMAND     Command that runs document Planners here.",
	"  --planner-uses SERVICE        Repeatable. A hosted service the Planner",
	"                                command uses: relay-git, github-tools",
	"                                (needs relay-git and takes effect only",
	"                                where pushes route through Chopin's git",
	"                                proxy and the server offers pull request",
	"                                tools), relay-git-header (needs relay-git;",
	"                                git gets the relay's key in a header, never",
	"                                in a URL), or relay-credentials. Requires",
	"                                --planner-command.",
	"  --env KEY=VALUE               Repeatable. Saves a non-secret environment",
	"                                variable in config.json for every launch's",
	"                                agent and Planner. Refuses CHOPIN_* and PATH.",
	"  --install COMMAND             Repeatable. Runs once with Node.js and npm to",
	"                                install a custom agent into tools.",
	"  --planner-install COMMAND     Repeatable. Runs once with Node.js and npm to",
	"                                install the Planner command into tools.",
	"  --install-from DIRECTORY      Mounts a read-only copy of DIRECTORY at",
	"                                /install-from while building tools. Requires",
	"                                --install or --planner-install.",
	"  --sandbox-host HOST           Repeatable. Allows sandboxed agents to reach",
	"                                HOST, *.HOST, or HOST:PORT beyond the built-in",
	"                                allowlist.",
	"  --image-helper SOCKET         Absolute path of the Unix socket of a Linux",
	"                                pool image's privileged helper. The VM pairs",
	"                                through it when Chopin has snapshot images",
	"                                on, and snapshots use it.",
	"  --snapshot-root DIRECTORY     Absolute path of a Linux pool image's",
	"                                root-owned snapshot disk, with its snapshot",
	"                                engine at DIRECTORY/engine/bin/atomic.",
	"                                Requires --image-helper. Without it, Planners",
	"                                save no snapshots and no base is built here.",
	"  --snapshot-image-size SIZE    Size of a repository base image built on this",
	"                                machine, in bytes or GiB, such as 64GiB: at",
	"                                least 1 GiB, in whole 4096-byte blocks.",
	"                                Requires --snapshot-root.",
	"  --guest-size CPUS:MEMORY_MIB  Size of each guest virtual machine on a Linux",
	"                                pool machine, such as 4:8192. With it,",
	"                                repository bases are built in guest machines.",
	"                                Requires --snapshot-root.",
	"",
	"Options for connect only:",
	"  --name MACHINE_NAME           Machine label used when pairing. Default: host",
	"                                name.",
	"  --attest AUDIENCE             Pairs an Azure virtual machine (VM) using its",
	"                                managed identity token for AUDIENCE. Mutually",
	"                                exclusive with CHOPIN_POOL_KEY.",
	"  --attest-client-id CLIENT_ID  User-assigned managed identity client ID for",
	"                                direct Azure metadata pairing. Requires --attest.",
	"  --pool-resource-id RESOURCE_ID",
	"                                Full Azure VM resource ID from provisioning.",
	"                                Required when the VM pairs through the image",
	"                                helper.",
	"  --install-service             If set, checks that the agent answers within 30",
	"                                seconds, connects once, installs a background",
	"                                service (systemd on Linux or Task Scheduler on",
	"                                Windows), and exits.",
	"",
	"Windows setup options:",
	"  --for LOCAL_USER              Required. Non-administrator local user chopin",
	"                                runs as.",
	"",
	"Environment:",
	"  CHOPIN_URL       Chopin server origin (HTTPS, or HTTP on loopback) for init",
	`                   and connect; saved for status and the service. Default:`,
	`                   ${DEFAULT_URL}.`,
	"  CHOPIN_HOME      State directory for machine token, locks, and launch or",
	"                   Planner folders. Default: $XDG_STATE_HOME/chopin/connector",
	"                   (~/.local/state/chopin/connector).",
	"  CHOPIN_POOL_KEY  One-time operator pairing key for non-Azure machines. Never",
	"                   pass on the command line; mutually exclusive with --attest.",
	"",
	"Examples:",
	"  Stage a pool machine image:",
	`    CHOPIN_URL=https://chopin.example ${SELF} init --agent atomic`,
	"  Stage a Linux pool image with its snapshot disk and image helper:",
	`    CHOPIN_URL=https://chopin.example ${SELF} init --agent atomic \\`,
	"      --snapshot-root /var/lib/chopin-snapshots \\",
	"      --image-helper /run/chopin-images.sock --snapshot-image-size 64GiB",
	"",
	"  Boot and register a prepared 8-core Azure VM:",
	`    ${SELF} connect --attest AUDIENCE --name linux-01 --capability size:8 \\`,
	"      --install-service",
	"",
	"Exit codes:",
	"  0     The command succeeded.",
	"  1     The command ran and failed, or a value it was given can't be used,",
	"        such as an --env, --capability, or --install-from folder that isn't",
	"        valid. The message says why and what to do.",
	"  2     The command was called wrongly: no command, an unknown command,",
	"        option, or built-in agent, a missing value, no agent, or an option",
	"        init or a prepared boot doesn't take. The message says what to change.",
	"  3     The VM already used its pairing token, Chopin refused to pair it again",
	"        after a lost answer, or the VM can't register its helper key any more.",
	"        Stop retrying; the scaler replaces the VM.",
	"  130   Interrupted by a second Ctrl+C while stopping.",
	"  3010  windows setup enabled a Windows feature that requires a reboot; restart",
	"        and re-run the same command.",
].join("\n");

/**
 * A help block's lines as `command`'s help shows them. init takes no size and pairs nothing, so its
 * help leaves out `--capability size:CORES` and what only pairing reads from the environment.
 */
function shownFor(command: string, title: string, blocks: Map<string, string[]>) {
	let lines = blocks.get(title) ?? [];
	if (command !== "init") return lines;
	let left = (start: string) => {
		let at = lines.findIndex(line => line.startsWith(start));
		if (at < 0) return;
		let end = lines.findIndex((line, index) => index > at && /^ {2}\S/.test(line));
		lines = [...lines.slice(0, at), ...end < 0 ? [] : lines.slice(end)];
	};
	left("  --capability size:CORES");
	left("  CHOPIN_POOL_KEY");
	return lines;
}

/** The help's blocks, each a titled section ("Commands:", "Exit codes:") with its lines. */
function helpBlocks() {
	let blocks = new Map<string, string[]>();
	for (let block of HELP.split("\n\n")) {
		let [title, ...lines] = block.split("\n");
		blocks.set(title!, lines);
	}
	return blocks;
}

/**
 * The help for one command: its usage and what it does, the options and environment it takes,
 * an example where there is one, and the exit codes. `help`, `version` and anything else get the
 * whole help.
 */
export function commandHelp(command: string) {
	let blocks = helpBlocks();
	let entries = blocks.get("Commands:") ?? [];
	let at = entries.findIndex(line => line.startsWith(`  ${command} `) || line === `  ${command}`);
	if (at < 0 || command === "help" || command === "version") return HELP;
	let next = entries.findIndex((line, index) => index > at && /^ {2}\S/.test(line));
	let [usage, ...about] = entries.slice(at, next < 0 ? undefined : next);
	let sections: Record<string, string[]> = {
		init: ["Options for init and connect:", "Environment:"],
		connect: ["Options for init and connect:", "Options for connect only:", "Environment:"],
		windows: ["Windows setup options:"],
	};
	// The help's examples are blocks of their own: staging an image, then booting a prepared VM.
	let boot = [...blocks].find(([title]) => title.includes("Boot and register"));
	let example = command === "init"
		? blocks.get("Examples:") ?? []
		: command === "connect" && boot
		? [boot[0], ...boot[1]]
		: [];
	return [
		`Usage: ${SELF} ${usage!.trim()}`,
		"",
		...about.map(line => line.trim()),
		...(sections[command] ?? []).flatMap(title => [
			"",
			// One command's help says what it takes, not which other command shares it.
			title === "Options for init and connect:"
				? "Options:"
				: title === "Options for connect only:"
				? "Options for pairing at boot:"
				: title,
			...shownFor(command, title, blocks),
		]),
		...example.length ? ["", "Example:", ...example] : [],
		"",
		"Exit codes:",
		...blocks.get("Exit codes:") ?? [],
		"",
		`Run \`${SELF} help\` for every command.`,
	].join("\n");
}

/** Runs the `chopin` command `argv` names; `injected` stands in for this machine in tests. */
/** One of `chopin`'s commands (`COMMANDS`). */
type Command = {
	run: (args: string[], injected: Injected) => Promise<void>;
	/** Refuses its words when they alone are wrong, before anything is read or written. */
	check?: (args: string[]) => unknown;
	/** Its subcommands, each a word after it. */
	subcommands?: readonly string[];
	/**
	 * Whether it reads or writes anything in the state folder, which is then made private, and what
	 * it keeps checked (`securedState`), before it runs at all; or, where it doesn't, why.
	 */
	state: true | string;
};

/** Every command `chopin` takes, by its name, and what each does with the state folder. */
export const COMMANDS: Record<string, Command> = {
	init: {
		run: (args, injected) => connect(args, injected, "init"),
		check: args => connectArguments(args, "init"),
		state: true,
	},
	connect: { run: connect, check: args => connectArguments(args, "connect"), state: true },
	status: { run: statusCommand, check: statusArguments, state: true },
	windows: {
		// It sets this machine up, elevated, with nothing to stand in for it: never from a test.
		run: async args => {
			// `chopin windows` alone asks what it does.
			if (!args.length) {
				console.log(commandHelp("windows"));
				return;
			}
			refuseUnderTest(
				"set this machine up (chopin windows)",
				"Nothing stands in for it: its tests call windowsCommand directly, on a machine CI makes "
					+ "for them.",
			);
			await windowsCommand(args);
		},
		subcommands: ["setup"],
		state: "it sets Windows up, elevated, and keeps nothing in the state folder",
	},
	version: { run: async () => console.log(`chopin ${VERSION}`), state: "it only prints" },
	help: { run: async () => console.log(HELP), state: "it only prints" },
};

const ALIASES: Record<string, string> = {
	"--version": "version",
	"-v": "version",
	"--help": "help",
	"-h": "help",
};

/** The most lines of the error a command ends with that the terminal shows. */
const ENDED_LINES = 40;

/**
 * The error a command ends with, as the terminal shows it: its words can quote Chopin's or an agent's,
 * so each line as shownText shows it, and its lines are its own, as a usage's are, up to ENDED_LINES
 * of them, saying how many more there are.
 */
function endedWith(message: string) {
	let lines = message.split("\n");
	let more = lines.length - ENDED_LINES;
	return [
		...lines.slice(0, ENDED_LINES).map(line => shownText(line)),
		...more > 0 ? [`… ${more} more ${more === 1 ? "line" : "lines"}`] : [],
	].join("\n");
}

/** Whether a command's own words, before any `--` and what follows it, ask for the help. */
function askedForHelp(args: string[]) {
	let own = args.indexOf("--") < 0 ? args : args.slice(0, args.indexOf("--"));
	return own.some(word => word === "--help" || word === "-h");
}

export async function runCli(argv: string[], injected: Injected = {}) {
	let [mode, ...args] = argv;
	try {
		let command = mode === undefined ? undefined : COMMANDS[ALIASES[mode] ?? mode];
		if (!command || !Object.hasOwn(COMMANDS, ALIASES[mode!] ?? mode!)) {
			// No command shows the help; an unknown one says so in one line, as the terminal shows it.
			createOutput().error(
				mode === undefined ? HELP : `Unknown command: ${shownText(mode)}. ${HELP_HINT}`,
			);
			setExitCode(2);
			return;
		}
		// `--help` or `-h` with any command shows the help, and does nothing else.
		if (askedForHelp(args)) {
			console.log(commandHelp(ALIASES[mode!] ?? mode!));
			return;
		}
		// Words wrong on their own are refused before the state folder is touched.
		command.check?.(args);
		// The state folder it names is made private, and what it keeps checked, before the command
		// reads or writes anything there, whichever command and subcommand it is.
		if (command.state === true) await securedState(injected);
		await command.run(args, injected);
	} catch (error) {
		if (!(error instanceof Error && error.name === "AbortError")) {
			let said = connectorMessage(error)
				?? (error instanceof Error ? endedWith(error.message) : "Connector failed");
			// A mistake in how a command was called ends by saying where every option is described.
			createOutput().error(error instanceof UsageError ? `${said}\n${HELP_HINT}` : said);
			setExitCode(error instanceof PoolImageReplacement ? 3 : error instanceof UsageError ? 2 : 1);
		}
	}
}

if (import.meta.main) {
	await runCli(process.argv.slice(2));
	// Every command ends here with the code it set, whole on Windows too (see `endWhole`).
	await endWhole();
}
