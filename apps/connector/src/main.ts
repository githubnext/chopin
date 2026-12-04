import { appIdFor } from "./windows-session";
import { windowsCommand, windowsSetupReport } from "./windows-setup";
import { endWhole, setExitCode } from "./exit";
import { appendFileSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, resolve } from "node:path";
import { acpCommand, AGENTS } from "@chopin/protocol/agents";
import { checkAgent } from "./acp";
import { sweepGitFolders } from "./git-host";
import { withoutGitHub } from "./github-token";
import type { AgentInfo } from "./acp";
import { ConnectorStopped, serveWork } from "./connection";
import { remote, reportOnRequests } from "./mcp";
import { DRAIN_TIMED_OUT, drainFile, onDrainRequest, requestDrain } from "./drain";
import { runsGuestLaunches, sweepGuests } from "./guests";
import { checkCapabilities, checkPoolSize, machineCapabilities } from "./capabilities";
import { parseArgs, useBaseDir } from "./args";
import {
	connectorMessage,
	forget,
	machineToken,
	machineTokenToUse,
	pair,
	poolKey,
	register,
	reportAgent,
	reportCapability,
	reportMachineStoreProblem,
	runAgentsIn,
	secureState,
	SELF,
	type StateAccess,
	unpair,
	vmIdentity,
	watchState,
} from "./machine";
import { createOutput, type Output } from "./output";
import { commandWords, dispatchedPlanners } from "./planner";
import { launchGate } from "./launch-gate";
import { runWork } from "./run";
import { type ConnectSettings, type PreparedPool, readConfig, updateConfig } from "./config";
import {
	CONNECT_FIRST,
	installService,
	logPath,
	onStopRequest,
	programAt,
	refuseUnderTest,
	restartService,
	ServiceError,
	type ServiceHost,
	serviceStatus,
	stablePath,
	systemHost,
	uninstallService,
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
import { checkMxcPool, machineRecipes, openMachineSandbox } from "./machine-sandbox";
import type { SupportHost } from "./launch-spec";
import { provideMachineStore, storeReport } from "./machine-store";
import type { MachineStoreOutcome } from "./machine-store";
import { HOST_NAME, loopbackName, type SandboxSettings, validHostEntry } from "./sandbox-policy";
import {
	CONNECTOR_CAPABILITIES_HEADER,
	CONNECTOR_DRAINING_HEADER,
	CONNECTOR_GUESTS_HEADER,
	CONNECTOR_POOL_HEADER,
	runsAgentsApart,
	sandboxLabel,
} from "@chopin/protocol/connector";
import {
	hostSize,
	keepLimits,
	machineCap,
	type ResourcePool,
	resourcePool,
	resourcesWords,
	savedLimits,
} from "./resources";
import {
	buildsAtOnceRecord,
	connectors,
	drainingRecord,
	lockWorkspace,
	startFailures,
	stateDirectory,
	waitingLaunches,
} from "./workspace";
import { background, every, later } from "./background";
import { errorLine, redacted, shownText } from "./terminal-text";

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
	/** Whether a Linux pool machine's MXC runs launches apart, before `pair --pool` pairs it. */
	checkPool?: (directory: string, output: Output) => Promise<void>;
	/** Where its work's repositories come from, which a stand-in clones from no GitHub. */
	checkouts?: typeof machineCheckouts;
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

/** `status [--json]`: this machine's chopin, pairing, connectors, service and log. */
async function statusCommand(args: string[], injected: Injected = {}) {
	let parsed = parseArgs(args, { flags: ["json"] });
	if (parsed.positional.length || parsed.rest) throw new Error(`Usage: ${SELF} status [--json]`);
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

/** Interrupt a command at the first Ctrl-C; a second exits at once. */
function interruptible() {
	let abort = new AbortController();
	let stop = () => {
		if (abort.signal.aborted) process.exit(130);
		abort.abort();
		process.once("SIGINT", () => process.exit(130));
	};
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	return {
		signal: abort.signal,
		done() {
			process.removeListener("SIGINT", stop);
			process.removeListener("SIGTERM", stop);
		},
	};
}

/**
 * `pair [--label <name>] [--attest <audience> [--attest-client-id <client ID>]]`: pair this machine
 * into the server's pool and store its token, replacing any earlier one: with the one-time pool
 * pairing key in CHOPIN_POOL_KEY, which an operator made for its label, or its Azure VM's attested
 * identity. A pool machine is the server's, and runs anyone's work it places there. `--pool`, which
 * every pairing is, is taken and changes nothing.
 */
async function pairCommand(args: string[], injected: Injected = {}) {
	let parsed = parseArgs(args, {
		flags: ["pool"],
		options: ["label", "attest", "attest-client-id"],
	});
	if (parsed.positional.length || parsed.rest) {
		throw new Error(
			`Usage: ${SELF} pair [--label <name>] [--attest <audience> [--attest-client-id <client ID>]]`,
		);
	}
	let attest = attestedAs(parsed.options.get("attest"));
	let clientId = attestingIdentity(attest, parsed.options.get("attest-client-id"));
	// A machine that can't run its launches apart is never paired: it could run no work.
	let support = requireSupport(injected.support);
	let pool = attest ? undefined : poolKey();
	let output = createOutput();
	// A Linux pool machine whose MXC can't run launches apart is never paired either.
	if (support.engine === "mxc") {
		await (injected.checkPool ?? checkMxcPool)(stateDirectory(), output);
	}
	let label = parsed.options.get("label") ?? hostname();
	let run = interruptible();
	try {
		runAgentsIn(support);
		let url = await server();
		let token = await pair({
			url,
			label,
			directory: stateDirectory(),
			output,
			signal: run.signal,
			...pool ? { pool } : {},
			...attest ? { attestation: await vmIdentity(attest, { clientId }) } : {},
		});
		if (token) {
			output.say(`${output.style.green("✓ Paired.")} This machine is ${label} in Chopin's pool.`);
			let store = await provideMachineStore({
				url,
				token,
				directory: stateDirectory(),
				signal: run.signal,
			});
			sayStore(output, store);
			// No connection follows to tell Chopin, so the Machines page hears it now; best-effort.
			if (store.state === "failed") {
				await reportMachineStoreProblem(url, token, store.reason, run.signal).catch(() => {});
			}
		}
	} finally {
		runAgentsIn(undefined);
		run.done();
	}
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

/** `unpair`: revoke this machine's token on the server and delete it here. */
async function unpairCommand(args: string[]) {
	let parsed = parseArgs(args);
	if (parsed.positional.length || parsed.rest) throw new Error(`Usage: ${SELF} unpair`);
	let url = await server();
	let result = await unpair(url, stateDirectory());
	// What its launches left goes too, unless a connector still runs them: each of its launches
	// removes its own as it ends, which the revocation ends.
	if (!(await connectors(stateDirectory())).some(item => item.running)) {
		await sweepGuests(stateDirectory());
	}
	createOutput().say(
		result === "unpaired"
			? `Unpaired this machine from ${url}.`
			: `This machine is not paired with ${url}.`,
	);
}

/**
 * `command` with its program, or the one behind `env`, by the full path this shell finds it at,
 * so service install runs that program whatever its own PATH finds. One this shell finds only
 * through a per-shell or temporary directory, as fnm's, is saved by its stable path, saying so;
 * one with no stable path is saved with a warning, as service install would refuse it.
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
			`${word} is ${found}, which lasts only as long as this shell, so chopin service install `
				+ "will refuse it.",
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

/** A mistake in how a command was called, which exits 2. */
class UsageError extends Error {}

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
 * copied. `--install-service` installs the service once connected, then stops; `injected` stands
 * in for this machine's service manager and chopin in tests.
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
	return `An agent's sandbox was kept from reaching ${entry}. To allow it: ${SELF} connect `
		+ `--sandbox-host ${allowed}, then service install again if it runs as a service.`;
}

/** The settings a connect may be given, which a prepared image's boot is given none of. */
const SETTINGS_LISTS = ["env", "sandbox-host", "install", "planner-install", "capability"];
const SETTINGS_OPTIONS = ["planner-command", "agent", "install-from"];

/**
 * `--prepare` stages a pool machine's image: it takes nothing that pairs, names the machine or
 * installs a service, which its boot does.
 */
function refusePrepareWith(parsed: ReturnType<typeof parseArgs>) {
	let refused = [
		...["install-service", "service", "skip-check"].filter(flag => parsed.flags.has(flag)),
		...["name", "attest", "attest-client-id"].filter(option => parsed.options.has(option)),
	];
	if (refused.length) {
		throw new UsageError(
			`--prepare pairs nothing and installs no service, so it takes no ${
				refused.map(name => `--${name}`).join(" or ")
			}.`,
		);
	}
}

/**
 * A prepared image's boot runs on what `--prepare` saved, and is given no settings of its own but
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
			}. Make the image again with ${SELF} connect --pool --prepare to change them.`,
		);
	}
}

/**
 * Refuses to start a prepared image's machine whose staged files aren't the ones `--prepare`
 * recorded: another chopin, or a different `--install-from` folder. Nothing is paired.
 */
async function checkPrepared(record: PreparedPool, installFrom: string | undefined) {
	let again = `Make the image again with ${SELF} connect --pool --prepare.`;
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

export async function connect(args: string[], injected: Injected = {}) {
	let parsed = parseArgs(args, {
		// `--pool`, which every connect is, is taken and changes nothing.
		flags: ["service", "install-service", "skip-check", "pool", "prepare"],
		options: ["planner-command", "name", "agent", "install-from", "attest", "attest-client-id"],
		lists: ["env", "sandbox-host", "install", "planner-install", "capability"],
	});
	// A pool machine's connect takes no checkout: every launch clones its own repository.
	if (parsed.positional.length) throw new UsageError(USAGE);
	let service = parsed.flags.has("service");
	let directory = stateDirectory();
	let config = await readConfig(directory);
	let saved = service ? config.service?.settings : undefined;
	/**
	 * `--prepare`, as a pool machine's image is made: everything connect would fetch or build is
	 * staged, with the settings given, and nothing is paired or installed (see `preparedRecord`).
	 */
	let preparing = parsed.flags.has("prepare");
	if (preparing) refusePrepareWith(parsed);
	/**
	 * The settings a prepared image's boot runs on (`connect --pool --attest … --install-service`, given
	 * no settings of its own): what `--prepare` saved. A boot given settings is refused, so the image
	 * stays the one place they come from.
	 */
	let prepared = !service && !preparing && config.connect?.prepared ? config.connect : undefined;
	if (prepared) refusePreparedWith(parsed);
	let given = saved ?? prepared;
	if (
		service
		&& (parsed.rest || parsed.lists.size || parsed.options.size || parsed.flags.size > 1)
	) {
		throw new Error(
			`${SELF} connect --service takes no other arguments; it runs what ${SELF} service install saved.`,
		);
	}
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
		?? JSON.parse(process.env.CHOPIN_ACP_COMMAND ?? "[]");
	if (
		!Array.isArray(command) || !command.length
		|| command.some(item => typeof item !== "string" || !item)
	) {
		throw new Error(USAGE);
	}
	let plannerLine = parsed.options.get("planner-command");
	let plannerCommand = given?.plannerCommand ?? (plannerLine === undefined
		? JSON.parse(process.env.CHOPIN_PLANNER_COMMAND ?? "[]")
		: commandWords(plannerLine));
	// A Planner command lets Chopin ask this machine to run the Planner of a document.
	if (
		!Array.isArray(plannerCommand) || plannerCommand.some(item => typeof item !== "string" || !item)
	) {
		throw new Error(USAGE);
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
	// What a prepared image staged is what this chopin finds, or nothing is paired.
	/**
	 * What `--prepare` staged for the settings this runs on: a prepared image's boot, or the service it
	 * installed, which runs on the same. Either refuses to start when what is staged changed.
	 */
	let staged = (saved ?? prepared)?.prepared;
	if (staged) await checkPrepared(staged, installFrom);
	if (installFrom !== undefined && !agentInstall?.length && !plannerInstall?.length) {
		throw new Error(
			"--install-from names a folder for the commands of --install and --planner-install to read, "
				+ "and this connect has neither.",
		);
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
	let url = given?.server ?? await server();
	// A pool machine names the one size it was made for, whatever ran it: a connect or its service.
	// An image serves every size: `--prepare` needs none, and its boot gives it.
	if (!preparing) checkPoolSize(capabilities);
	// The service runs what a terminal's connect saves, by the full paths this shell found.
	let saving = service ? { command, plannerCommand } : {
		command: await savedCommand(command, process.cwd()),
		plannerCommand: plannerCommand.length
			? await savedCommand(plannerCommand, process.cwd())
			: plannerCommand,
	};
	/** What `--prepare` staged, kept with the settings it was staged for. */
	let preparedRecord = staged;
	let save = () =>
		updateConfig(directory, value => {
			value.connect = {
				server: url,
				...(agentId === undefined ? {} : { agent: agentId }),
				command: saving.command,
				plannerCommand: saving.plannerCommand,
				...(Object.keys(env).length ? { env } : {}),
				...(Object.keys(sandboxSettings).length ? { sandbox: sandboxSettings } : {}),
				...(agentInstall?.length ? { install: agentInstall } : {}),
				...(plannerInstall?.length ? { plannerInstall } : {}),
				...(installFrom === undefined ? {} : { installFrom }),
				pool: true as const,
				...(capabilities.length ? { capabilities } : {}),
				...(attest === undefined ? {} : { attest }),
				...(preparedRecord ? { prepared: preparedRecord } : {}),
			};
		});
	if (!service && (await connectors(directory)).some(item => item.service && item.running)) {
		await save();
		createOutput().say(
			"The chopin service is running on this machine. Saved your settings; run chopin service "
				+ "install to use them.",
		);
		return;
	}
	let program = basename(command[programAt(command)] ?? "");
	/** This connection's token, once it has registered, to tell Chopin about the agent later. */
	let connectionToken: string | undefined;
	let output = createOutput();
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
	let release: (() => Promise<void>) | undefined;
	try {
		requireSupport(injected.support);
		// One connector runs for a base dir: it is the machine, serving every repository. It holds the
		// base dir before it opens the sandboxes, whose tools it keeps there.
		release = await lockWorkspace(directory, directory, {
			service,
			plannerCommand: plannerCommand.length > 0,
		});
		sweepGitFolders(directory);
		// A drain asked of an earlier connector ended with it.
		await rm(drainFile(directory), { force: true });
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
		let cap = machineCap(service, appIdFor(directory), { failed: capFailed });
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
			let paired = await machineToken(directory, url);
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
			`✓ Prepared this pool machine for its image: MXC ${preparedRecord.mxc.version}, its agents' tools and its settings for ${url}. Nothing was paired. At boot, ${SELF} connect --pool --attest <audience> --name <name> --install-service --capability size:<cores> pairs it and runs these settings.`,
		);
		return;
	}
	/**
	 * Keep the agent's name and version, as it answered ACP initialize, for the next connection to
	 * send; told to Chopin at once when this one is connected, as at its first job.
	 */
	let rememberAgent = async (agent: AgentInfo, token?: string) => {
		let before = (await readConfig(directory)).agents?.[program];
		if (before?.name === agent.name && before.version === agent.version) return;
		await updateConfig(directory, value => {
			value.agents = { ...value.agents, [program]: agent };
		}).catch(() => {});
		if (token) await reportAgent(url, token, agent);
	};
	/**
	 * Ask the agent its name and version once per connection, as the start check does, so Chopin
	 * knows them before any job. It runs beside the connection, never holding it up; an agent that
	 * doesn't answer within 10 seconds is left unnamed until a job or the next connection.
	 */
	let probeAgent = (token: string, signal: AbortSignal) => {
		background(
			"ask the agent its name",
			checkAgent(command, {
				cwd: checkFolder(directory),
				// In a sandbox, as a run's agent starts: with nothing of the machine's GitHub setup.
				env: withoutGitHub({ ...env }),
				timeoutMs: 30_000,
				signal,
				sandbox,
				onInfo: agent => background("remember the agent", rememberAgent(agent, token)),
			}).catch(() => {}),
		);
	};
	// The service install check runs only once connected; a machine about to pair checks first, so
	// a pairing key isn't spent on an agent that can't start or isn't signed in. One that fails lets
	// go of the sandboxes and the base dir before it says so.
	try {
		if (installing && !parsed.flags.has("skip-check") && !await machineToken(directory, url)) {
			let failed = await checkAgent(command, {
				cwd: checkFolder(directory),
				env: withoutGitHub({ ...env }),
				timeoutMs: 30_000,
				sandbox,
				onInfo: agent => background("remember the agent", rememberAgent(agent)),
			});
			if (failed) {
				let secrets = Object.values(env);
				let masked = (text: string) => redacted(text, secrets);
				throw new Error(
					[
						`${command[programAt(command)]} didn't answer ACP initialize (${
							shownText(failed.how, { masked })
						}${
							failed.stderr
								? `: ${shownText(failed.stderr.split("\n")[0]!, { limit: 200, masked })}`
								: ""
						}), so nothing was paired.`,
						"Check that it starts in its sandbox (with your --install commands, for an agent that "
						+ "isn't built in), then run this command again. For an agent that can't start "
						+ "without a terminal, add --skip-check.",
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
	background("record how many builds run at once", builds.record(pool.builds()));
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
		abort.abort();
	};
	/** Why it stopped, when another chopin found that others could change its state folder. */
	let untrusted: string | undefined;
	let unwatchState = watchState(directory, why => {
		untrusted = why;
		abort.abort();
	}, injected.state);
	/**
	 * Since when the machine drains (`chopin service drain`), once asked: what runs goes on, nothing
	 * new starts, and Chopin hears it on every request, until this connector stops.
	 */
	let drainingSince: number | undefined;
	let drainRecord = drainingRecord(directory, directory);
	/** The Planners Chopin asked this connection to run, for what a drain waits on. */
	let dispatchedNow: { serving(): number } | undefined;
	let recordDrain = () =>
		drainingSince === undefined ? undefined : drainRecord.record({
			since: drainingSince,
			runs: going,
			planners: dispatchedNow?.serving() ?? 0,
		});
	let drainTimer: ReturnType<typeof setInterval> | undefined;
	/** Asks Chopin at once again, so it hears now what every request says, as that it drains. */
	let pokePolls: (() => void) | undefined;
	let unwatchDrain = onDrainRequest(directory, () => {
		drainingSince = Date.now();
		pokePolls?.();
		output.say(
			"Draining: chopin finishes what runs here and starts nothing new, until it restarts.",
		);
		background("record the drain", recordDrain);
		drainTimer = every("record the drain", 1000, recordDrain);
		drainTimer.unref?.();
	});
	// The first Ctrl-C reports running work as stopped, then disconnects; a second forces exit.
	let stop = () => {
		if (abort.signal.aborted) process.exit(130);
		abort.abort();
		process.once("SIGINT", () => process.exit(130));
	};
	process.once("SIGINT", stop);
	process.once("SIGTERM", stop);
	// Task Scheduler ends a task without a signal, so `service restart` asks through a file.
	let unwatch = service ? onStopRequest(directory, stop) : () => {};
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
		background("record how many builds run at once", builds.record(pool.builds()));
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
	try {
		if (runsAgentsApart(report)) runAgentsIn(report);
		// Every request says this connector runs guest launches apart (see `guests.ts`) where its
		// sandbox does, what the machine has that a launch may need, that it is a pool machine, and
		// whether it drains.
		let reported = machineCapabilities(capabilities).join(",");
		reportOnRequests(() => ({
			...pool.headers(),
			...runsGuestLaunches(report) ? { [CONNECTOR_GUESTS_HEADER]: "1" } : {},
			[CONNECTOR_CAPABILITIES_HEADER]: reported,
			[CONNECTOR_POOL_HEADER]: "1",
			...drainingSince === undefined ? {} : { [CONNECTOR_DRAINING_HEADER]: "1" },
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
		// Asked for as it pairs, so it is held in memory no longer than that.
		let attestation = !stored && attestPairing
			? await vmIdentity(attestPairing, { clientId: attestClientId })
			: undefined;
		let machine = stored
			?? await pair({
				url,
				label: name || hostname(),
				directory,
				output,
				signal: abort.signal,
				...poolPairing ? { pool: poolPairing } : {},
				...attestation ? { attestation } : {},
			});
		if (!machine) return;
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
		let agentStore = store.state === "ready" ? store.store : undefined;
		if (agentStore) sandbox.allow?.(agentStore.host);
		let storeProblem = store.state === "failed" ? store.reason : undefined;
		let announced = false;
		/** Chopin refused the machine token: what its launches left goes once they stopped. */
		let revoked = false;
		// Planner backends run beside the work loop with this machine token and stop with it, so
		// none outlives a revoked token and a machine paired again starts them with its new one.
		let planners = new AbortController();
		// The Planners Chopin asks for, each a launch of the document's requester.
		let dispatched = plannerCommand.length
			? dispatchedPlanners({
				url,
				machine,
				command: plannerCommand,
				checkouts,
				directory,
				output,
				signal: AbortSignal.any([abort.signal, planners.signal]),
				failures,
				env,
				sandbox,
				...(agentStore ? { agentStore } : {}),
				// How many Planner launches start at once, in the order they asked.
				gate: launchGate(),
				draining: () => drainingSince !== undefined,
			})
			: undefined;
		dispatchedNow = dispatched;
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
							plannerCommand: plannerCommand.length > 0,
							agent: (await readConfig(directory)).agents?.[program],
							sandbox: report,
							...(storeProblem ? { storeProblem } : {}),
							pool: true,
						},
					);
					connectionToken = registration.token;
					limits(registration.resources);
					let api = await remote(url, connectionToken, signal);
					probeAgent(connectionToken, AbortSignal.any([abort.signal, signal]));
					if (!announced) {
						output.connected();
						output.say(output.style.dim(sandboxLabel(report)));
						output.say(output.style.dim(resourcesWords(pool, uncapped)));
						// Only a connect that got this far saves its settings for service install.
						if (!service) await save();
						// The connection disconnects once it is serving, then the service installs.
						if (installing) {
							install = true;
							later("disconnect to install the service", 0, () => abort.abort());
						}
					}
					announced = true;
					return api;
				},
				// A machine that can't run its sandboxes any more leaves, once its runs have ended.
				signal: AbortSignal.any([abort.signal, planners.signal]),
				output,
				...(dispatched ? { planners: dispatched } : {}),
				limits,
				// Never into room a launch it couldn't end still holds.
				builds: () => Math.max(0, pool.builds().count - pool.held().builds),
				draining: () => drainingSince !== undefined,
				poke: poke => {
					pokePolls = poke;
				},
				run: async (api, kind, claim) => {
					going++;
					try {
						return await runWork(api, kind, claim, {
							onAgent: agent =>
								background("remember the agent", rememberAgent(agent, connectionToken)),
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
							...(agentStore ? { agentStore } : {}),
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
		process.removeListener("SIGTERM", stop);
		unwatch();
		unwatchState();
		closeCap?.();
		unwatchDrain();
		clearInterval(drainTimer);
		try {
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
			check: !parsed.flags.has("skip-check"),
			support: injected.support,
			recipes: injected.recipes,
			openSandbox: injected.openSandbox,
		});
	}
}

const NOT_INSTALLED = "chopin service install needs the installed chopin, not connector.js. "
	+ "Install it with install.sh or install.ps1 (see docs/local-experiments.md), then run it from "
	+ "there.";

/** This chopin's path when it is the installed binary, which the service runs. */
function installedChopin() {
	return Bun.isStandaloneExecutable ? process.execPath : undefined;
}

/** `chopin service install`, which `connect --install-service` also runs once connected. */
async function installCommand(options: {
	allowDowngrade?: boolean;
	/** Whether to start the agent once, as the service would, before installing. */
	check?: boolean;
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
			let stop = running.some(item => item.service)
				? `${SELF} service drain --wait, then ${SELF} service uninstall`
				: `end its ${SELF} connect`;
			throw new ServiceError(
				`chopin is running on this pool machine (process ${
					running.map(item => item.pid).join(", ")
				}), and installing the service beside it would check its agents where its launches run. Nothing was installed. Stop it first (${stop}), then install the service again.`,
			);
		}
	}
	let url = saved.server;
	if (process.env.CHOPIN_URL && origin(process.env.CHOPIN_URL) !== url) {
		throw new ServiceError(
			`CHOPIN_URL is ${origin(process.env.CHOPIN_URL)}, but chopin connect saved ${url}. `
				+ "Nothing was installed. Run chopin connect again with the server you want, then "
				+ "chopin service install.",
		);
	}
	if (!await machineToken(directory, url)) {
		throw new ServiceError(
			`This machine is not paired with ${url}. Run \`${SELF} pair\` first, then install the `
				+ "service.",
		);
	}
	// A service on a machine that can't run its sandboxes would run nothing, --skip-check or not.
	requireSupport(options.support);
	// Every tool the saved settings need is built before the service is installed, so the service
	// starts at once and the first document's Planner with it; --skip-check leaves out only the
	// agent's start, in a sandbox, as the service will start it. It holds no base dir, so it removes
	// nothing a running service's launches left.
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
			return options.check
				? await checkAgent(settings.command, {
					cwd: checkFolder(directory),
					env: withoutGitHub({ ...settings.env }),
					timeoutMs: 30_000,
					sandbox,
				})
				: undefined;
		} finally {
			await sandbox.close();
		}
	};
	let installed = await installService(host, { executable: options.executable, directory }, {
		allowDowngrade: !!options.allowDowngrade,
		check,
	});
	output.say(
		`${output.style.green("✓ Installed the chopin service")} (${installed.manager}). `
			+ `It connects this machine to ${url} as chopin connect last did.`,
		output.style.dim(
			"  To change what it runs, run chopin connect again with new arguments, then chopin "
				+ "service install again.",
		),
		output.style.dim(`  Definition: ${installed.definition}`),
		output.style.dim(`  Log: ${installed.log}`),
		...installed.notes.map(note => output.style.dim(`  ${note}`)),
	);
}

const SERVICE_USAGE = `Usage: ${SELF} service install [--allow-downgrade] [--skip-check] | `
	+ `${SELF} service status | restart | uninstall | drain [--wait [<seconds>]]`;

/** `service install|status|restart|uninstall`: run `connect` as this user's background service. */
async function serviceCommand(args: string[], injected: Injected = {}) {
	let [action, ...rest] = args;
	let parsed = parseArgs(
		rest,
		action === "install"
			? { flags: ["allow-downgrade", "skip-check"] }
			: action === "drain"
			? { flags: ["wait"] }
			: {},
	);
	if (action === "drain") {
		// `--wait` alone waits as long as it takes; `--wait <seconds>` that long at most.
		let [seconds, ...more] = parsed.positional;
		if (
			parsed.rest || more.length
			|| seconds !== undefined && (!parsed.flags.has("wait") || !/^\d{1,9}$/.test(seconds))
		) {
			throw new Error(SERVICE_USAGE);
		}
		let output = createOutput();
		let code = await requestDrain(stateDirectory(), {
			...parsed.flags.has("wait")
				? { waitMs: seconds === undefined ? Infinity : Number(seconds) * 1000 }
				: {},
			say: line => output.say(line),
		});
		if (code === DRAIN_TIMED_OUT) setExitCode(DRAIN_TIMED_OUT);
		return;
	}
	if (parsed.positional.length || parsed.rest) throw new Error(SERVICE_USAGE);
	let directory = stateDirectory();
	let host = injected.host ?? systemHost();
	let output = createOutput();
	let lines = (notes: string[]) => notes.map(note => output.style.dim(`  ${note}`));
	if (action === "install") {
		await installCommand({
			allowDowngrade: parsed.flags.has("allow-downgrade"),
			check: !parsed.flags.has("skip-check"),
			host: injected.host,
			executable: injected.executable ?? installedChopin(),
			support: injected.support,
			recipes: injected.recipes,
			openSandbox: injected.openSandbox,
		});
		return;
	}
	if (action === "status") {
		let status = await serviceStatus(host, directory);
		output.say(
			`Service: ${status.state} (${status.manager}${status.pid ? `, pid ${status.pid}` : ""})`,
			output.style.dim(`  Definition: ${status.definition}`),
			output.style.dim(`  Log: ${status.log}`),
			...lines(status.notes),
		);
	} else if (action === "restart") {
		let restarted = await restartService(host, directory);
		output.say(`${output.style.green("✓ Restarted the chopin service")} (${restarted.manager}).`);
	} else if (action === "uninstall") {
		let removed = await uninstallService(host, directory);
		output.say(
			removed.removed
				? `${output.style.green("✓ Removed the chopin service")} (${removed.definition}).`
				: "The chopin service is not installed.",
			...lines(removed.notes),
		);
	} else {
		throw new Error(SERVICE_USAGE);
	}
}

const USAGE = `Usage: CHOPIN_URL=https://your-instance ${SELF} connect [--name <label>] `
	+ "[--attest <audience> [--attest-client-id <client ID>]] --capability size:<cores> "
	+ "[--capability <label>]... [--planner-command <command>] [--env KEY=VALUE]... "
	+ "[--install-service [--skip-check]] (--agent <id> [-- <extra arguments>] | -- <ACP command>)";

const HELP = [
	`Usage: ${SELF} <command> [--base-dir <dir>]`,
	"",
	"chopin runs this machine as a pool machine: Chopin owns it and places on it the launches of",
	"the people it admits, each in a sandbox of its own (an MXC sandbox on Linux, a Windows session",
	"on Windows), cloning its own repository with its own token into a folder of its own, which goes",
	"when it ends.",
	"",
	"Commands:",
	"  pair [--label <name>] [--attest <audience> [--attest-client-id <client ID>]]",
	"      Pair this machine into Chopin's pool (once) and store its token. Pairing again replaces",
	"      it. It pairs with a one-time pool pairing key an operator made for its label, in",
	"      CHOPIN_POOL_KEY (never on the command line), or, on an Azure VM, with --attest",
	"      <audience>: its managed identity's token for the audience Chopin's operator set, from the",
	"      VM's metadata service. --attest-client-id names that user-assigned identity by its",
	"      client ID. --label names the machine in Chopin (default: this computer's hostname).",
	"  unpair",
	"      Revoke this machine's token in Chopin and delete it here.",
	"  connect [--name <label>] --capability size:<cores> --agent <id> [-- <arguments>]",
	"      Run the launches Chopin places here with an ACP agent.",
	`      --agent names a built-in agent (${
		AGENTS.map(agent => agent.id).join(", ")
	}) and runs its ACP command with the`,
	"      variables it needs; arguments after -- are added to its command. For any other ACP",
	"      agent, give its command after -- instead of --agent.",
	"      Pairs this machine first if it isn't paired yet, as pair does. --name <label> names it",
	"      in Chopin as it pairs (default: the hostname).",
	"      Once connected, saves what it runs for service install, with the agent and Planner",
	"      command by the full path this shell finds them at.",
	"      --planner-command <command> lets Chopin start the Planners of its documents here.",
	"      CHOPIN_PLANNER_COMMAND may hold the command as a JSON array.",
	"      --env KEY=VALUE (repeatable) sets a variable for every launch's agent and Planner. It is",
	"      saved in config.json and reaches every launch, so never put a secret there. CHOPIN_* and",
	"      PATH are refused.",
	"      --install <command> (repeatable) installs an agent chopin has no recipe for in its",
	"      launches' tools, and --planner-install <command> the Planner command; they run once,",
	"      with Node.js and npm. --install-from <folder> gives them a read-only copy of a folder at",
	"      /install-from, such as packages fetched with an operator's sign-in.",
	"      --sandbox-host <host> (repeatable) lets agents reach a host beyond the built-in list.",
	"      --install-service connects once, then stops and runs service install, so one command",
	"      sets up the service. --skip-check passes on to it.",
	"      It needs exactly one --capability size:<cores>, the pool size it was made for.",
	"      --capability <label> (repeatable) says what else this machine has that a document may",
	"      need, such as tool:verus; chopin adds its OS and architecture (os:linux, arch:x64) itself.",
	"      --prepare stages a pool machine's image: it installs MXC, checks that this machine runs",
	"      each launch apart, builds the agents' tools and saves the settings given, and pairs",
	"      nothing, installs no service and needs no server. At boot, connect --attest <audience>",
	"      --name <name> --install-service, given no settings of its own, runs on them, and refuses",
	"      to start when what was staged has changed. One image serves every pool size, so the",
	"      boot gives --capability size:<cores>, added to the image's labels.",
	"      --pool, which every connect and pair is, is taken and changes nothing.",
	"  status [--json]",
	"      Show this chopin's version, the server, whether this machine is paired and Chopin",
	"      still accepts it, the connector running here, an agent or Planner that keeps failing to",
	"      start, the service, what it runs, and the log path.",
	"  service install [--allow-downgrade] [--skip-check]",
	"      Run what connect last ran as this user's background service (systemd or Task",
	"      Scheduler), so it starts again after a reboot. Later connects don't change it; to",
	"      change what it runs, run connect again with new arguments, then service install again.",
	"      First it starts the agent as the service would and refuses one that doesn't answer",
	"      within 10 seconds; --skip-check skips that. A service a newer chopin installed is kept",
	"      unless --allow-downgrade. On a Linux pool machine it refuses while a chopin connector",
	"      runs.",
	"  service status | restart | uninstall",
	"      Show whether it is running, stopped, restart-pending or not-installed; restart it;",
	"      or stop and remove it, keeping the pairing and config.",
	"  service drain [--wait [<seconds>]]",
	"      Ask the running connector to finish what runs and start nothing new, until it",
	"      restarts. --wait waits until nothing runs, exiting 0, or exits 75 once <seconds> pass",
	"      with something still running.",
	"  windows setup --for <local user> [--block-ntlm]",
	"      On Windows, once, as an administrator (an elevated shell, or SYSTEM): install the",
	"      session helper and the checkout projection for the local user chopin runs as, not an",
	"      administrator, and turn on the Projected File System. Running it again repairs or",
	"      finishes it. --block-ntlm also refuses NTLM sign-ins to file shares, so a launch can't",
	"      write files to a share.",
	"  windows allow-ntlm [--force]",
	"      Put NTLM sign-ins to file shares back as they were before chopin changed them;",
	"      --force does so even over a change made by hand since.",
	"  windows uninstall",
	"      Remove the session helper and the checkout projection.",
	"  windows smb-exception add|remove <server> | list",
	"      The file-share servers NTLM sign-ins are still allowed to (exact names or addresses).",
	"  version    Print the CLI version.",
	"  help       Show this help.",
	"",
	"--base-dir (or CHOPIN_HOME) is where the machine token, locks, and the launches' and Planners'",
	"folders live (default ~/.local/state/chopin/connector).",
	"CHOPIN_URL names your Chopin instance for connect, which saves it for the other commands",
	`and the service (default: ${DEFAULT_URL}).`,
].join("\n");

/** Runs the `chopin` command `argv` names; `injected` stands in for this machine in tests. */
/** One of `chopin`'s commands (`COMMANDS`). */
type Command = {
	run: (args: string[], injected: Injected) => Promise<void>;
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
	connect: { run: connect, state: true },
	service: {
		run: serviceCommand,
		subcommands: ["install", "status", "restart", "uninstall", "drain"],
		state: true,
	},
	status: { run: statusCommand, state: true },
	pair: { run: pairCommand, state: true },
	unpair: { run: unpairCommand, state: true },
	windows: {
		// It sets this machine up, elevated, with nothing to stand in for it: never from a test.
		run: async args => {
			refuseUnderTest(
				"set this machine up (chopin windows)",
				"Nothing stands in for it: its tests call windowsCommand directly, on a machine CI makes "
					+ "for them.",
			);
			await windowsCommand(args);
		},
		subcommands: ["setup", "uninstall", "allow-ntlm", "smb-exception"],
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

export async function runCli(argv: string[], injected: Injected = {}) {
	let [mode, ...args] = argv;
	try {
		let command = mode === undefined ? undefined : COMMANDS[ALIASES[mode] ?? mode];
		if (!command || !Object.hasOwn(COMMANDS, ALIASES[mode!] ?? mode!)) {
			// The help as it is laid out, after the command given as the terminal shows it.
			createOutput().error(mode ? `Unknown command: ${shownText(mode)}\n\n${HELP}` : HELP);
			setExitCode(1);
			return;
		}
		// The state folder it names is made private, and what it keeps checked, before the command
		// reads or writes anything there, whichever command and subcommand it is.
		if (command.state === true) {
			useBaseDir(args);
			await securedState(injected);
		}
		await command.run(args, injected);
	} catch (error) {
		if (!(error instanceof Error && error.name === "AbortError")) {
			createOutput().error(
				connectorMessage(error)
					?? (error instanceof Error ? endedWith(error.message) : "Connector failed"),
			);
			setExitCode(error instanceof UsageError ? 2 : 1);
		}
	}
}

if (import.meta.main) {
	await runCli(process.argv.slice(2));
	// Every command ends here with the code it set, whole on Windows too (see `endWhole`).
	await endWhole();
}
