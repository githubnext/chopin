import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, win32 } from "node:path";
import { PassThrough } from "node:stream";
import { startAiRelay } from "./ai-relay";
import { guestBridge } from "./bridge";
import type { ImageRecipe } from "./images";
import { guestProgram, programAt, SandboxRefused } from "./launch-spec";
import { holdDisk } from "./planner-disks";
import type { AgentKind } from "@chopin/protocol/connector";
import type { Admission, ResourcePool } from "./resources";
import { awaitingStart, type Launch, OutOfMemory, type Sandbox, type Spawned } from "./sandbox";
import { allowedEntry, allowedHosts, HOST_NAME, type SandboxSettings } from "./sandbox-policy";
import { launchSecrets, startProxy } from "./sandbox-proxy";
import { hostLoopbackInGuest } from "./launch-spec";
import {
	checkOwnFolder,
	letEveryoneSee,
	makePrivateFolder,
	sidKnown,
	takeSid,
} from "./windows-acl";
import { WINDOWS_PREPARE } from "./windows-prepare";
import {
	type Attached,
	HelperRefused,
	inJob,
	PROJECTION_PROGRAM,
	type SessionHelper,
	sessionHelper,
} from "./windows-helper";
import {
	type AgentUser,
	orphanedSessions,
	recordedSessionIds,
	type Session,
	sweepSessions,
	type WindowsSessions,
	windowsSessions,
	type WxcRun,
	wxcRunner,
} from "./windows-session";
import type { StartProbe } from "./workspace";
import {
	icaclsAccess,
	invalidWindowsName,
	seedHomes,
	type ToolsRunner,
	windowsChopinRoot,
	windowsPath,
	type WindowsTools,
	windowsToolsRoot,
	type WindowsToolsStore,
	windowsToolsStore,
} from "./windows-tools";
import type { Downloader } from "./images";
import { background, every, later } from "./background";

/**
 * The folder every Windows launch's repositories are named under (`Sandbox.work`), which each
 * launch has as a folder of its own: a launch's command, working directory and environment name it,
 * and the sandbox puts that launch's folder in its place.
 */
export const WINDOWS_WORK = "C:\\chopin-work";

/** What the proxy is reached as in a launch's network: its own loopback, where the relay listens. */
const NO_PROXY = "localhost,127.0.0.1,::1";

/**
 * How the sandbox changes who may reach a folder: one launch's agent account, for its life, or a
 * Planner's group, for the Planner's.
 */
export type FolderAccess = {
	/**
	 * Makes `folder` reachable by the connector's user, SYSTEM and Administrators alone, in the call
	 * that makes it; nothing made in it later can keep them out. A folder already there is refused,
	 * unless `there`, when it must be a folder of the connector's (never a link) and gets that access.
	 */
	own(folder: string, there?: boolean): Promise<void>;
	/**
	 * Lets `sid`, an account or a group, read (`"read"`) or change (`"change"`) `folder` and everything
	 * in it, or only see `folder` itself (`"see"`: its own attributes, nothing in it). Refuses a
	 * `folder` that is a link, or isn't the connector's.
	 */
	lend(folder: string, sid: string, mode: "read" | "change" | "see"): Promise<void>;
	/** Takes back everything `lend` gave `sid` on `folder`, refusing as `lend` does. */
	take(folder: string, sid: string): Promise<void>;
	/**
	 * Lets every account see `folder` itself, its own attributes alone, nothing in it, and changes
	 * nothing in it. Answers false, changing nothing, for a folder that isn't the connector's (its
	 * user's, SYSTEM's or the Administrators') or whose access it may not change, or a link.
	 */
	show(folder: string): Promise<boolean>;
};

const run = (file: string, args: string[]) =>
	new Promise<void>((resolve, reject) => {
		execFile(file, args, { windowsHide: true, timeout: 10 * 60_000 }, (error, _out, stderr) =>
			error
				? reject(new Error(`${file} ${args[0]} failed: ${String(stderr).trim() || error.message}`))
				: resolve());
	});

/**
 * `FolderAccess` by `windows-acl` and `icacls`, with inheritable entries Windows carries to
 * everything inside (never through a link inside: measured, it doesn't follow one). A folder lent to
 * change is lent to `OWNER RIGHTS` too, as Modify: what a launch makes there it may change, never
 * shut the connector out of.
 */
export function icaclsFolders(systemRoot = process.env.SystemRoot || "C:\\Windows"): FolderAccess {
	let icacls = join(systemRoot, "System32", "icacls.exe");
	return {
		async own(folder, there) {
			makePrivateFolder(folder, there);
		},
		async lend(folder, sid, mode) {
			checkOwnFolder(folder);
			await run(icacls, [
				folder,
				"/grant",
				mode === "see" ? `*${sid}:(RA)` : `*${sid}:(OI)(CI)${mode === "read" ? "RX" : "M"}`,
				...mode === "change" ? ["*S-1-3-4:(OI)(CI)M"] : [],
				"/q",
			]);
		},
		async take(folder, sid) {
			checkOwnFolder(folder);
			// A group deleted since it was lent the folder, as the helper's `drop` deletes a Planner's
			// group, is one icacls can't name: its entries are taken out of the folder by its SID.
			if (!sidKnown(sid)) {
				takeSid(folder, sid);
				return;
			}
			await run(icacls, [folder, "/remove:g", `*${sid}`, "/q"]);
		},
		async show(folder) {
			return letEveryoneSee(folder);
		},
	};
}

/** A folder a launch's command and environment name, and the folder the launch has in its place. */
export type Move = [from: string, to: string];

const IMAGE_PLACEHOLDER = "{image}";
const FLAG_OR_NAME_PREFIX = /^(?:--?[A-Za-z0-9][A-Za-z0-9._-]*|[A-Za-z_][A-Za-z0-9_]*)=/;

/**
 * Expands a Windows launch command argument whose whole value (or the value after a single
 * `<flag>=` or `<NAME>=` prefix) is `{image}` or `{image}` followed by a valid Windows relative
 * path under `imageRoot`, normalizing slashes in that relative path. Leaves opaque inline text,
 * non-flag/non-NAME prefixes, embedded placeholders, invalid Windows path components (such as `:`,
 * quotes, pipes, control characters, trailing dots/spaces, `.`, `..`, or reserved device names),
 * and any path traversing outside `imageRoot` byte-for-byte unchanged.
 */
export function expandImage(value: string, imageRoot: string): string {
	if (!imageRoot) return value;
	let matched = FLAG_OR_NAME_PREFIX.exec(value);
	let prefix = matched ? matched[0] : "";
	let candidate = matched ? value.slice(prefix.length) : value;
	if (!candidate.startsWith(IMAGE_PLACEHOLDER)) return value;
	let tail = candidate.slice(IMAGE_PLACEHOLDER.length);
	if (tail !== "" && tail[0] !== "\\" && tail[0] !== "/") return value;
	if (tail.includes(IMAGE_PLACEHOLDER)) return value;
	if (tail) {
		let body = tail.length > 1 && (tail.endsWith("\\") || tail.endsWith("/"))
			? tail.slice(1, -1)
			: tail.slice(1);
		if (body) {
			for (let part of body.split(/[\\/]/)) {
				if (invalidWindowsName(part) !== undefined) return value;
			}
		}
	}
	let joined = tail ? win32.join(imageRoot, tail.replaceAll("/", "\\")) : imageRoot;
	if (!under(joined, imageRoot)) return value;
	return prefix + joined;
}

/**
 * `value` with each folder `moves` names (any case, with either slash) named as the launch has it,
 * and a path under it as under the new one; a longer name that only starts the same is left alone.
 */
export function relocate(value: string, moves: readonly Move[]) {
	let out = "";
	let rest = value;
	search: while (rest) {
		let lower = rest.toLowerCase();
		let found: { at: number; from: string; to: string } | undefined;
		for (let [from, to] of moves) {
			for (let name of new Set([from, from.replaceAll("\\", "/")])) {
				let at = lower.indexOf(name.toLowerCase());
				while (at >= 0 && !/^($|[\\/\s"';,])/.test(rest.slice(at + name.length))) {
					at = lower.indexOf(name.toLowerCase(), at + 1);
				}
				if (at >= 0 && (!found || at < found.at)) found = { at, from: name, to };
			}
		}
		if (!found) break search;
		let after = rest.slice(found.at + found.from.length);
		let tail = /^[\\/][^\s"';,]*/.exec(after)?.[0] ?? "";
		out += `${rest.slice(0, found.at)}${win32.join(found.to, tail.replaceAll("/", "\\"))}`;
		rest = after.slice(tail.length);
	}
	return out + rest;
}

/** What a launch's program is given: its own variables over the tools', proxied, each name once. */
export function launchEnvironment(
	launch: Pick<Launch, "env">,
	tools: Pick<WindowsTools, "environment" | "path">,
	context: {
		moves: readonly Move[];
		temp: string;
		/** The tools' writable homes, seeded for this launch (see `seedHomes`). */
		homes?: Record<string, string>;
		proxyPort: number;
		hosts: readonly string[];
		systemRoot?: string;
	},
): Record<string, string> {
	let proxy = `http://127.0.0.1:${context.proxyPort}`;
	let environment: Record<string, string> = { ...tools.environment };
	let skip = new Set([
		"PATH",
		"HTTPS_PROXY",
		"HTTP_PROXY",
		"ALL_PROXY",
		"NO_PROXY",
		"TEMP",
		"TMP",
		"HOME",
		"USERPROFILE",
		"HOMEDRIVE",
		"HOMEPATH",
		"APPDATA",
		"LOCALAPPDATA",
		"USERNAME",
	]);
	for (let [name, value] of Object.entries(launch.env)) {
		if (value === undefined || skip.has(name.toUpperCase())) continue;
		environment[name] = hostLoopbackInGuest(relocate(value, context.moves), context.hosts);
	}
	Object.assign(environment, context.homes);
	let configs = Number(environment.GIT_CONFIG_COUNT ?? 0) || 0;
	return {
		...environment,
		Path: [...tools.path, ...windowsPath(context.systemRoot)].join(";"),
		TEMP: context.temp,
		TMP: context.temp,
		HTTPS_PROXY: proxy,
		HTTP_PROXY: proxy,
		NO_PROXY,
		NODE_USE_ENV_PROXY: "1",
		// The launch's account owns none of the clone's files: the connector's user made them.
		GIT_CONFIG_COUNT: String(configs + 1),
		[`GIT_CONFIG_KEY_${configs}`]: "safe.directory",
		[`GIT_CONFIG_VALUE_${configs}`]: "*",
	};
}

/** What a launch reads of the person's (one of its `reads`), shown at `at` while it runs. */
export type CheckoutAccess = (
	folder: string,
	at: string,
	agentSid: string,
) => Promise<{ stop(): Promise<void> }>;

/**
 * `CheckoutAccess` the way a Linux launch has it, a live read-only view served as the person:
 * `program` (`PROJECTION_PROGRAM`), running as the person, projects `folder` into `at`, which only
 * the launch's account reads, so `folder`'s own access never changes. Its stop ends the projection
 * and then removes `at`, and comes once nothing of the launch's session runs, since a process of it
 * holding a file there open would keep `at`. A projection never outlives the connector: its stdin
 * closes when the connector ends.
 */
export function projectedCheckouts(
	folders: FolderAccess,
	program = PROJECTION_PROGRAM,
): CheckoutAccess {
	return async (folder, at, agentSid) => {
		await folders.own(at);
		await folders.lend(at, agentSid, "read");
		let child = spawn(program, [folder, at], {
			stdio: ["pipe", "pipe", "pipe"],
			windowsHide: true,
		});
		let said = "";
		child.stderr.on("data", chunk => {
			if (said.length < 4096) said += chunk;
		});
		try {
			await new Promise<void>((resolve, reject) => {
				child.stdout.once("data", () => resolve());
				child.once("error", reject);
				child.once("exit", code => reject(new Error(said.trim() || `It ended (exit ${code}).`)));
			});
		} catch (error) {
			rmSync(at, { recursive: true, force: true });
			throw new SandboxRefused(
				`Not run: chopin couldn't show the launch ${folder}: ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		}
		child.stdout.resume();
		return {
			async stop() {
				if (child.exitCode === null && child.signalCode === null) {
					let exited = new Promise(resolve => child.once("exit", resolve));
					child.stdin.end();
					let late = later("kill the session helper's client", 10_000, () => child.kill());
					await exited;
					clearTimeout(late);
				}
				rmSync(at, { recursive: true, force: true });
			},
		};
	};
}

export type WindowsSandboxOptions = {
	directory: string;
	server: string;
	settings?: SandboxSettings;
	recipes: Map<string, ImageRecipe>;
	pool: ResourcePool;
	/** The pinned `wxc-exec.exe`. */
	wxcExec: string;
	/** Its MXC release and SHA-256, which `staged` names for `init` to record. */
	mxc?: { version: string; sha256: string };
	/**
	 * A pool machine prepared for its image (`chopin init`): it builds no tools directory, and refuses
	 * to open without each one it needs.
	 */
	prepared?: boolean;
	download: Downloader;
	refused?: (host: string, port: number, why: string) => void;
	building?: (recipes: ImageRecipe[]) => void;
	waiting?: (recipes: ImageRecipe[]) => void;
	/**
	 * Hears that Windows didn't end a launch's session, and why: the rest of the launch is let go of,
	 * and the session, which the next sweep ends, keeps its folder until then.
	 */
	unended?: (what: string, why: string) => void;
	/** Stand-ins, for tests. */
	helper?: SessionHelper;
	sessions?: WindowsSessions;
	tools?: WindowsToolsStore;
	folders?: FolderAccess;
	checkout?: CheckoutAccess;
	programData?: string;
	run?: WxcRun;
	agentUsers?: () => Promise<AgentUser[]>;
	probe?: StartProbe;
	/** How often a session Windows didn't end is tried again (`UNENDED_RETRY_MS`); for tests. */
	retryEndMs?: number;
};

/** What one launch holds while it runs, to be let go of once, however it ends. */
type Held = {
	session: Session;
	secret: string;
	/**
	 * The launch's own folder, which goes at its end: its temporary files, its repositories unless it
	 * is a Planner's, and its views of the person's folders. It is the connector's: the launch is lent
	 * what is in it, folder by folder, never it.
	 */
	folder: string;
	/** Where its repositories are: in its own folder, or in its Planner's, which stays. */
	work: string;
	/** The folders lent to its account, taken back at its end. */
	lent: string[];
	projections: Array<{ stop(): Promise<void> }>;
	/** The tools' writable homes, seeded in its folder. */
	homes: Record<string, string>;
	/** Whether its account has a network, or a Planner's group, for the helper to take back. */
	attached: boolean;
	/** The job that holds its session to its share, which each of its programs joins as it starts. */
	job?: Attached["job"];
	/** Its share of the machine's pool, which goes once its session has ended. */
	admission?: Admission;
	/** What kind of launch it is, which sizes its room. */
	kind?: AgentKind;
	/**
	 * Lets go of its room, held in place of its share once its launch ended for Chopin while Windows
	 * didn't end its session, which may still run (see `holdRoom`); until a later try ends it.
	 */
	unhold?: () => void;
	/**
	 * Asks the helper how it ended, once its session has stopped and before its record goes with its
	 * network (`begin`): never holding up the stop itself, and for `ENDED_ASK_MS` at most.
	 */
	observe?: () => Promise<void>;
};

/** How long a launch's end waits for the helper to say whether it ended the launch for memory. */
export const ENDED_ASK_MS = 3_000;

/**
 * What the sandbox records of a Planner's folder: whose disk it is, its group's SID (recorded before
 * the group is given anything), what its group was given, as `mode:path`, and what it is being given,
 * recorded before it is.
 */
type PlannerRecord = { disk: string; granted: string[]; group?: string; giving?: string[] };

/**
 * Where a Windows machine runs agents: each launch in an isolation session of its own, with its own
 * account, desktop and network, its repository in a folder only it and the connector reach, the
 * person's folders it reads shown to it read-only, and its only way out the allow-list proxy,
 * through the session helper's relay.
 *
 * A Planner's folder outlives its launches, as its disk does on Linux. Each launch is a new account,
 * so the folder is given once to a group of the Planner's own, which each of its launches joins
 * before its session signs in; it goes, with the group, once the Planner's disk does (its
 * Planner forgotten or started afresh).
 */
export async function createWindowsSandbox(options: WindowsSandboxOptions): Promise<Sandbox> {
	let { directory } = options;
	mkdirSync(directory, { recursive: true });
	let helper = options.helper ?? sessionHelper();
	let wxc = options.run ?? wxcRunner(options.wxcExec);
	let sessions = options.sessions
		?? windowsSessions({ state: directory, wxcExec: options.wxcExec });
	let folders = options.folders ?? icaclsFolders();
	let checkout = options.checkout ?? projectedCheckouts(folders);
	let root = windowsChopinRoot(directory, options.programData);
	let launches = join(root, "launches");
	let planners = join(root, "planners");
	// Before anything in it is made, listed or removed: the root is made the connector's (not a link,
	// nor another user's: see `ToolsAccess.secure`), and its launches' and Planners' folders the
	// connector's alone, so no one else can make, read or link anything in them.
	let access = icaclsAccess();
	let toolsRoot = windowsToolsRoot(directory, options.programData);
	if (!options.tools) await access.secure(toolsRoot);
	await folders.own(launches, true);
	await folders.own(planners, true);
	let plannerTree = (disk: string) => {
		let id = createHash("sha256").update(disk).digest("hex").slice(0, 16);
		return {
			id,
			folder: join(planners, id),
			group: `${sessions.appId}-${id}`,
			record: join(planners, `${id}.json`),
		};
	};
	/** Writes a Planner's record whole beside it, then in its place: a reader never sees half of one. */
	let writeRecord = (file: string, record: PlannerRecord) => {
		let next = `${file}.${randomBytes(4).toString("hex")}`;
		writeFileSync(next, JSON.stringify(record));
		renameSync(next, file);
	};
	let readRecord = (file: string): PlannerRecord | undefined => {
		try {
			let read = JSON.parse(readFileSync(file, "utf8")) as Partial<PlannerRecord>;
			if (typeof read.disk === "string" && Array.isArray(read.granted)) {
				return read as PlannerRecord;
			}
		} catch { /* None, or not one. */ }
		return undefined;
	};
	/**
	 * Takes back what a Planner's group was given, then deletes the group, then the Planner's folder and
	 * record; a group that can't go yet stays recorded. A launch of it a dead chopin left, not swept
	 * yet, still holds the group in its token after the group is deleted, so its grants go first,
	 * those outside the Planner's folder too.
	 */
	let forgetPlanner = async (id: string) => {
		let record = readRecord(join(planners, `${id}.json`));
		let group = record?.group;
		if (record && group) {
			let paths = new Set(
				[...record.granted, ...record.giving ?? []].map(key => key.slice(key.indexOf(":") + 1)),
			);
			for (let path of paths) {
				if (existsSync(path)) await folders.take(path, group);
			}
		}
		await helper.drop(`${sessions.appId}-${id}`);
		rmSync(join(planners, id), { recursive: true, force: true });
		rmSync(join(planners, `${id}.json`), { force: true });
	};
	/**
	 * What dead chopins left goes before anything is started, so a later proxy never serves it: their
	 * sessions first, since a process of one may hold a file of its launch's open, then the networks
	 * and group memberships the helper gave them, then their launches' folders, and the folders and
	 * groups of Planners whose disks are gone.
	 */
	let sweep = async () => {
		await sweepSessions({
			state: directory,
			run: wxc,
			...options.agentUsers ? { agentUsers: options.agentUsers } : {},
			...options.probe ? { probe: options.probe } : {},
		});
		await helper.sweep();
	};
	await sweep();
	// A launch's folder is named by its session's record, which the sweep keeps for a session that may
	// still run (another chopin's, or one Windows wouldn't end): only folders whose record went go. The
	// folders are listed before the records: a record is made before its folder, so one listed here
	// whose record isn't there after has ended, and a folder made since isn't looked at.
	let listed = readdirSync(launches);
	let recorded = recordedSessionIds(directory);
	for (let name of recorded ? listed.filter(name => !recorded.has(name)) : []) {
		try {
			rmSync(join(launches, name), { recursive: true, force: true });
		} catch { /* A file in it is still open; a later sweep removes it. */ }
	}
	/**
	 * The room a session takes that may still run outside the pool's launches, held at its kind's
	 * size (see `ResourcePool.hold`): Chopin hears it is held and admits nothing into it, and the pool
	 * counts it as taken. Answers what lets it go.
	 */
	let holdRoom = (kind: AgentKind, memoryMib?: number) =>
		options.pool.hold(
			kind,
			memoryMib ?? options.pool.applied().sizes?.[kind].memoryMib
				?? options.pool.applied().agentMemoryMib,
		);
	/**
	 * The sessions dead chopins left that the sweep couldn't end, by id, each holding its room until a
	 * later sweep ends it, before anything is let in: it may still run, and nothing started beside it
	 * may take more than the machine has.
	 */
	let orphans = new Map<string, () => void>();
	for (let record of await orphanedSessions(directory, options.probe)) {
		orphans.set(record.id, holdRoom(record.kind ?? "build"));
	}
	// A Planner whose disk is gone is forgotten, under its disk's hold (see `holdDisk`), which a chopin
	// starting it afresh has from before it forgets the old one until its new launch ends: one held
	// is left for the next start. One whose record can't be read is left too, as it can't be held.
	for (let name of readdirSync(planners).filter(name => /^[0-9a-f]{16}\.json$/.test(name))) {
		let record = readRecord(join(planners, name));
		if (!record || existsSync(record.disk)) continue;
		let release: () => Promise<void>;
		try {
			mkdirSync(dirname(record.disk), { recursive: true });
			release = await holdDisk(record.disk, 0);
		} catch {
			continue;
		}
		try {
			let now = readRecord(join(planners, name));
			if (now && !existsSync(now.disk)) await forgetPlanner(name.slice(0, 16)).catch(() => {});
		} finally {
			await release();
		}
	}
	// What every launch's account runs, in the root, which is the connector's: each made whole beside
	// where it goes, let be read by every account, then put in its place in one rename, as another
	// chopin's launch may be running the one there.
	let shared = async (name: string, made: (path: string) => void) => {
		let path = join(root, name);
		let next = `${path}.${randomBytes(4).toString("hex")}`;
		made(next);
		if (!options.tools) {
			await run(join(process.env.SystemRoot || "C:\\Windows", "System32", "icacls.exe"), [
				next,
				"/grant",
				"*S-1-5-32-545:RX",
				"/q",
			]);
		}
		renameSync(next, path);
		return path;
	};
	let bridgeSource = await guestBridge(directory);
	let bridge = await shared("bridge.mjs", path => copyFileSync(bridgeSource, path));
	let prepareScript = await shared("prepare.cjs", path => writeFileSync(path, WINDOWS_PREPARE));
	let aiRelay = startAiRelay({ reachedAs: HOST_NAME });
	let hosts = [...allowedHosts(options.server, options.settings?.hosts), aiRelay.host];
	let secrets = launchSecrets();
	/**
	 * Set once the helper refused a launch's kind, as one older than a pool that shares one budget
	 * does: no launch is said to be a Planner or a build again, and the helper never holds the pool
	 * that way (`windowsCap`'s `shared`).
	 */
	let kindless = false;
	let proxy = await startProxy({
		hosts,
		launches: secrets,
		...options.refused ? { refused: options.refused } : {},
	});
	/**
	 * Makes a session ready to run: provisioned, given what its account may reach (`lend`, before it
	 * signs in, which a group's membership must come before), started, and given its network, and,
	 * given the `size` its launch was let in with, the job that holds it to that share. Undone if any
	 * step fails.
	 */
	let prepare = async (
		lend: (session: Session, held: Held) => Promise<void>,
		admission?: Admission,
		kind?: AgentKind,
		signal?: AbortSignal,
	) => {
		if (signal?.aborted) {
			admission?.ended();
			throw signal.reason;
		}
		let size = admission?.size;
		let session = await sessions.provision(kind).catch(error => {
			// No session was made, so nothing of it runs.
			admission?.ended();
			throw error;
		});
		let secret = secrets.issue();
		let held: Held = {
			session,
			secret,
			folder: "",
			work: "",
			lent: [],
			projections: [],
			homes: {},
			attached: false,
			...admission ? { admission } : {},
			...kind ? { kind } : {},
		};
		try {
			signal?.throwIfAborted();
			await lend(session, held);
			signal?.throwIfAborted();
			await sessions.start(session);
			signal?.throwIfAborted();
			held.attached = true;
			let request = {
				agentUserName: session.agentUserName,
				appId: sessions.appId,
				proxyPort: proxy.port,
				secret,
				...size ? { memoryMib: size.memoryMib, cpus: size.processors } : {},
			};
			// What it is goes with its share, so a pool that shares one budget keeps its Planner and
			// ends a build first; a helper that refuses it is asked again without.
			let told = size && kind && !kindless;
			let attached = await helper.attach(told ? { ...request, kind } : request).catch(error => {
				if (!told || !(error instanceof HelperRefused) || error.code !== "malformed") throw error;
				kindless = true;
				return helper.attach(request);
			});
			if (attached.job) held.job = attached.job;
		} catch (error) {
			await release(held).catch(() => {});
			throw error;
		}
		return held;
	};
	/**
	 * Ends a launch's session, in the order Windows needs: its session stopped, then its network and
	 * groups taken back, then its account deleted. Answers whether it ended.
	 */
	let endSession = (held: Held) =>
		sessions.end(held.session, async () => {
			if (!held.attached) return;
			await held.observe?.();
			await helper.detach(held.session.agentUserName);
			held.attached = false;
		});
	/** Its folder and its room, once its session has ended. */
	let ended = (held: Held) => {
		if (held.folder) {
			try {
				rmSync(held.folder, { recursive: true, force: true });
			} catch { /* A file in it is still open; a later sweep removes it. */ }
		}
		held.admission?.ended();
		held.unhold?.();
	};
	/**
	 * The launches whose sessions Windows didn't end, each tried again every `UNENDED_RETRY_MS`; what
	 * one held goes once Windows ends it.
	 */
	let holding = new Set<Held>();
	/**
	 * Lets go of what a launch held: its session ended (`endSession`); then its secret, its views of
	 * the person's folders (which nothing of the session holds open now), what was lent, its folder
	 * and its share of the pool. A session Windows didn't end may still run: it keeps its record, its
	 * folder and its share until a later try ends it.
	 */
	let release = async (held: Held, what = "a tools build") => {
		let done = await endSession(held).then(() => true, error => {
			options.unended?.(what, error instanceof Error ? error.message : String(error));
			return false;
		});
		secrets.end(held.secret);
		for (let projection of held.projections) await projection.stop().catch(() => {});
		for (let folder of held.lent) {
			await folders.take(folder, held.session.agentUserSid).catch(() => {});
		}
		if (done) return ended(held);
		holding.add(held);
		// Its launch has ended for Chopin, but its session may still run: its room is held instead,
		// before its share goes, so no launch waiting for room is let into it in between.
		if (held.admission && held.kind) {
			let { admission, kind } = held;
			delete held.admission;
			held.unhold = holdRoom(kind, admission.size?.memoryMib);
			admission.ended();
		}
	};
	/**
	 * Tries again to end what Windows didn't: each launch's session it didn't end, and the sessions
	 * dead chopins left, by a sweep; each lets go of what it held once it ends. One try at a time.
	 */
	let trying: Promise<void> | undefined;
	let retry = () =>
		trying ??= (async () => {
			try {
				await retryOnce();
			} finally {
				trying = undefined;
			}
		})();
	let retryOnce = async () => {
		for (let held of holding) {
			if (!await endSession(held).then(() => true, () => false)) continue;
			holding.delete(held);
			ended(held);
		}
		if (!orphans.size) return;
		await sweep().catch(() => {});
		let left = recordedSessionIds(directory);
		if (!left) return;
		for (let [id, unhold] of orphans) {
			if (left.has(id)) continue;
			orphans.delete(id);
			try {
				rmSync(join(launches, id), { recursive: true, force: true });
			} catch { /* A file in it is still open; a later sweep removes it. */ }
			unhold();
		}
	};
	let retrying = every(
		"end the sessions Windows didn't",
		options.retryEndMs ?? UNENDED_RETRY_MS,
		() => holding.size || orphans.size ? retry() : undefined,
	);
	retrying.unref?.();
	/**
	 * Makes `launch`'s account a member of its Planner's group, the group given the Planner's folder
	 * and its `own` folders (each once, recorded), and answers where the Planner's repositories are.
	 */
	/**
	 * Lets every account see the folders that `path`, a folder of a launch's own in chopin's state
	 * (`directory`), is in: each one's own attributes alone, nothing in it, up from `path` while each
	 * is the connector's own (`FolderAccess.show`), the state folder and the profile's folders it is in
	 * among them.
	 * Node finds where a folder really is by reading the attributes of every folder it is in, which in
	 * a profile no other account may: a launch's Atomic couldn't read its AI accounts' model lists in
	 * its state otherwise. From the first folder that isn't the connector's up, nothing changes; one in
	 * chopin's state that isn't (a link, or another's) refuses the launch, which couldn't run there.
	 */
	let showWay = async (path: string) => {
		if (!under(path, directory)) return;
		for (let at = dirname(path); dirname(at) !== at; at = dirname(at)) {
			if (await folders.show(at)) continue;
			if (under(at, directory)) {
				throw new Error(
					`${at}, in chopin's state, is a link or another's, so a launch's programs couldn't find where its folders are.`,
				);
			}
			return;
		}
	};
	let joinPlanner = async (launch: Launch & { disk: string }, session: Session, held: Held) => {
		let tree = plannerTree(launch.disk);
		// Recorded before its group can exist, so a group is never left that no record names.
		let record = readRecord(tree.record);
		if (!record) {
			record = { disk: launch.disk, granted: [] };
			writeRecord(tree.record, record);
		}
		held.attached = true;
		let group = await helper.join({
			agentUserName: session.agentUserName,
			appId: sessions.appId,
			group: tree.group,
		});
		if (record.group !== group) {
			record.group = group;
			writeRecord(tree.record, record);
		}
		let writes = new Set([...launch.writable ?? [], ...launch.agentHome ? [launch.agentHome] : []]);
		let wanted: Array<[string, "read" | "change"]> = [
			[tree.folder, "change"],
			...[...new Set([...launch.own ?? [], ...writes])].map(path =>
				[path, writes.has(path) ? "change" : "read"] as [string, "read" | "change"]
			),
		];
		for (let [path, mode] of wanted) {
			let key = `${mode}:${path}`;
			if (record.granted.includes(key)) continue;
			// Recorded before it is given, so what a chopin that died giving it gave is still taken back
			// when the Planner is forgotten; given again by the next launch.
			record.giving = [...new Set([...record.giving ?? [], key])];
			writeRecord(tree.record, record);
			// The Planner's folder is made the connector's, in the folder of Planners, which is; its
			// own folders are the connector's state.
			if (path === tree.folder) await folders.own(path, true);
			else mkdirSync(path, { recursive: true });
			await folders.lend(path, group, mode);
			record.granted.push(key);
			record.giving = record.giving.filter(giving => giving !== key);
			writeRecord(tree.record, record);
		}
		for (let [path] of wanted) await showWay(path);
		return join(tree.folder, "work");
	};
	/** Runs `launch` in `held`'s session: in its job, through the launcher, where it has one (`inJob`). */
	let execIn = (
		held: Held,
		launch: {
			command: string[];
			cwd: string;
			env: Record<string, string | undefined>;
			stdin: "pipe" | "ignore";
		},
	) => sessions.exec(held.session, { ...launch, ...inJob(held.job, launch.command, launch.env) });
	/**
	 * Makes `launch`'s repository ready in its session (`WINDOWS_PREPARE`), from its session's view of
	 * the repository's source, before its program runs; throws, saying what git said, where it can't,
	 * and at once when `signal` ends (the launch stopped), whose release stops the session's git.
	 */
	let prepareRepository = async (
		launch: Launch,
		made: WindowsTools,
		held: Held,
		signal: AbortSignal,
	) => {
		signal.throwIfAborted();
		let repository = launch.repository!;
		let moves = movesOf(launch, held);
		let child = execIn(held, {
			command: ["node.exe", prepareScript],
			cwd: join(held.folder, "tmp"),
			env: {
				...launchEnvironment(launch, made, {
					moves,
					temp: join(held.folder, "tmp"),
					homes: held.homes,
					proxyPort: proxy.port,
					hosts,
				}),
				CHOPIN_GUEST_REPOSITORY: relocate(repository.path, moves),
				CHOPIN_GUEST_SOURCE: sourceFolder(held),
				...repository.dissociate ? { CHOPIN_GUEST_DISSOCIATE: "1" } : {},
				...repository.origin
					? { CHOPIN_GUEST_ORIGIN: hostLoopbackInGuest(repository.origin, hosts) }
					: {},
				...repository.commit ? { CHOPIN_GUEST_COMMIT: repository.commit } : {},
				...repository.branch ? { CHOPIN_GUEST_BRANCH: repository.branch } : {},
			},
			stdin: "ignore",
		});
		let said = "";
		child.stdout?.resume();
		child.stderr?.on("data", chunk => {
			if (said.length < 4096) said += chunk;
		});
		let code = await new Promise<number | null>((resolve, reject) => {
			let stop = () => {
				child.kill();
				reject(signal.reason);
			};
			if (signal.aborted) return stop();
			signal.addEventListener("abort", stop, { once: true });
			let done = (code: number | null) => {
				signal.removeEventListener("abort", stop);
				resolve(code);
			};
			child.once("error", () => done(null));
			child.once("close", done);
		});
		if (code !== 0) {
			throw new SandboxRefused(
				`Not run: the launch's repository couldn't be made ready in its session: ${
					said.trim() || `git ended with ${code}`
				}`,
			);
		}
	};
	let toolsRunner: ToolsRunner = async build => {
		let held = await prepare(session => build.lend(session.agentUserSid));
		try {
			let child = sessions.exec(held.session, {
				command: { commandLine: build.commandLine },
				cwd: build.cwd,
				env: {
					...build.environment,
					HTTPS_PROXY: `http://127.0.0.1:${proxy.port}`,
					HTTP_PROXY: `http://127.0.0.1:${proxy.port}`,
					NO_PROXY,
					NODE_USE_ENV_PROXY: "1",
				},
				stdin: "ignore",
			});
			let output = "";
			child.stdout?.on("data", chunk => output += chunk);
			child.stderr?.on("data", chunk => output += chunk);
			let code = await new Promise<number | null>(resolve => {
				child.once("error", () => resolve(null));
				child.once("close", resolve);
			});
			return { code, output };
		} finally {
			await release(held);
		}
	};
	let tools: WindowsToolsStore;
	try {
		tools = options.tools ?? await windowsToolsStore(options.recipes, {
			base: directory,
			root: toolsRoot,
			run: toolsRunner,
			download: options.download,
			access,
			sweep: () => sweep(),
			...options.building ? { building: options.building } : {},
			...options.waiting ? { waiting: options.waiting } : {},
			...options.prepared ? { prepared: true } : {},
		});
		await tools.ready();
	} catch (error) {
		clearInterval(retrying);
		for (let unhold of orphans.values()) unhold();
		orphans.clear();
		await proxy.close();
		await aiRelay.close();
		throw error;
	}
	/**
	 * The launches running now, by their agent account, each with what ends it saying why: the
	 * helper may find one must end (`SessionHelper.ended`), which it asks every `ENDED_EVERY_MS`
	 * while any runs.
	 */
	let closing = new AbortController();
	let active = new Map<Held, () => Promise<void>>();
	let releasing = new Set<Promise<void>>();
	let preparing = new Set<Promise<unknown>>();
	let track = (work: () => Promise<void>) => {
		let done!: Promise<void>;
		done = (async () => {
			try {
				await work();
			} finally {
				releasing.delete(done);
			}
		})();
		releasing.add(done);
		return done;
	};
	let releaseTracked = (held: Held, what: string) =>
		track(async () => {
			await release(held, what).catch(() => {});
		});
	let running = new Map<string, (ended: { reason: string; outOfMemory: boolean }) => void>();
	let watching = every("ask which launches must end", ENDED_EVERY_MS, () => {
		if (!running.size) return;
		return helper.ended().then(ended => {
			for (let [agent, end] of ended) running.get(agent)?.(end);
		}, () => {});
	});
	watching.unref?.();
	/**
	 * Starts `launch` in its prepared session: its program, with live stdio, until it ends. What it
	 * uses is in its pool's count once it starts (`Admission.booted`).
	 */
	let begin = (launch: Launch, made: WindowsTools, held: Held, admission: Admission): Spawned => {
		let moves = movesOf(launch, held);
		let at = programAt(launch.command);
		// The program by the name its session finds it by on the tools' PATH, never the host's path to it.
		let child = execIn(held, {
			command: launch.command.map((word, index) =>
				index === at
					? guestProgram(word, "win32")
					: expandImage(relocate(word, moves), made.root)
			),
			cwd: runsIn(launch) === "work" ? held.work : relocate(launch.cwd, moves),
			env: launchEnvironment(launch, made, {
				moves,
				temp: join(held.folder, "tmp"),
				homes: held.homes,
				proxyPort: proxy.port,
				hosts,
			}),
			stdin: launch.stdin,
		});
		let agent = held.session.agentUserName;
		/**
		 * Why the helper ended it, where it did because its pool's memory was full: said as it exits
		 * (`out-of-memory`), so its run tells Chopin it ran out of memory, never the helper's words.
		 */
		let outOfMemory: string | undefined;
		/**
		 * Whether the helper ended it for memory, asked once, unless `watching` heard it already: as it
		 * exits, or once its session has stopped, whichever comes first, and always before its record
		 * goes, while the helper still holds it. The helper may end it between two of `watching`'s asks.
		 * A helper that doesn't answer within `ENDED_ASK_MS` holds up neither.
		 */
		let observed: Promise<void> | undefined;
		let observe = () =>
			observed ??= outOfMemory !== undefined ? Promise.resolve() : new Promise<void>(resolve => {
				let timer = later(
					"stop waiting for the helper to say how a launch ended",
					ENDED_ASK_MS,
					resolve,
				);
				let answered = () => {
					clearTimeout(timer);
					resolve();
				};
				background(
					"ask the helper how a launch ended",
					helper.ended().then(ended => {
						let end = ended.get(agent);
						if (end?.outOfMemory) outOfMemory ??= end.reason;
						answered();
					}, answered),
				);
			});
		held.observe = observe;
		let stopping: Promise<void> | undefined;
		let cutGrace: (() => void) | undefined;
		let stop = (graceMs: number) => {
			if (graceMs <= 0) cutGrace?.();
			return stopping ??= (() => {
				let done = track(async () => {
					child.stdin?.end();
					if (child.exitCode === null && child.signalCode === null && graceMs > 0) {
						await new Promise(resolve => {
							let finish = () => {
								clearTimeout(timer);
								child.off("exit", finish);
								cutGrace = undefined;
								resolve(undefined);
							};
							let timer = later("stop waiting for a launch to end", graceMs, finish);
							cutGrace = finish;
							child.once("exit", finish);
						});
					}
					await release(held, launch.what ?? "an agent").catch(() => {});
				});
				active.delete(held);
				return done;
			})();
		};
		active.set(held, () => stop(0));
		// Its stderr, and what chopin says there of why it ended it.
		let errors = new PassThrough();
		child.stderr!.pipe(errors);
		running.set(agent, end => {
			if (end.outOfMemory) outOfMemory ??= end.reason;
			else if (!errors.writableEnded) errors.write(`${end.reason}\n`);
			background("end a launch's session", stop(0));
		});
		let launched = Object.assign(new EventEmitter(), {
			stdin: child.stdin,
			stdout: child.stdout!,
			stderr: errors,
			get pid() {
				return child.pid;
			},
			get exitCode() {
				return child.exitCode;
			},
			get signalCode() {
				return child.signalCode;
			},
			kill(signal?: NodeJS.Signals | number) {
				background("end a launch's session", stop(signal === "SIGKILL" ? 0 : 10_000));
				return true;
			},
			stopSession: stop,
			relocate: (value: string) => relocate(value, moves),
		});
		child.once("spawn", () => {
			admission.booted();
			launched.emit("workload");
		});
		child.once("error", error => launched.emit("error", error));
		/** Its exit, heard once the helper was asked whether it ended it for memory, which is said first. */
		let exiting: Promise<void> | undefined;
		child.once("exit", (code, signal) => {
			exiting = (async () => {
				await observe();
				if (outOfMemory !== undefined) launched.emit("out-of-memory", new OutOfMemory(outOfMemory));
				launched.emit("exit", code, signal);
			})();
		});
		child.once("close", (code, signal) => {
			running.delete(agent);
			background("end a launch's session", async () => {
				try {
					await exiting;
					await stop(0);
				} finally {
					launched.emit("close", code, signal);
				}
			});
		});
		return launched as unknown as Spawned;
	};
	return {
		report: { engine: "windows" },
		...options.mxc ? { staged: { mxc: options.mxc, tools: tools.keys() } } : {},
		spawn(launch) {
			if (closing.signal.aborted) {
				throw new SandboxRefused("Not run: the Windows sandbox is closing.");
			}
			let program = guestProgram(launch.command[programAt(launch.command)] ?? "", "win32");
			if (!tools.has(program)) {
				throw new SandboxRefused(
					`Not run: chopin has no tools for ${program || "this command"} here.`,
				);
			}
			if (!runsIn(launch)) {
				throw new SandboxRefused(
					`Not run: ${launch.cwd} is no folder its session may open. A launch runs in its work folder, a folder of the person's it reads, or one of its own.`,
				);
			}
			let { pool } = options;
			return awaitingStart(
				launch.stdin,
				signal => {
					let launchSignal = AbortSignal.any([signal, closing.signal]);
					let prep = (async () => {
						let made = await tools.tools(program);
						let admission = await pool.admit({
							kind: launch.kind,
							...launch.what ? { what: launch.what } : {},
							signal: launchSignal,
						});
						let held: Held | undefined;
						try {
							held = await prepare(
								async (session, held) => {
									// The launch's folder is made the connector's, in the folder of launches, which is;
									// the launch is lent what it uses in it, folder by folder, before its session signs
									// in, so it can never put a link where a folder the connector uses is.
									held.folder = join(launches, session.id);
									await folders.own(held.folder);
									// Each lent folder is noted as it is lent, so a failure takes back exactly what was given.
									let lend = async (path: string, mode: "read" | "change" | "see") => {
										await folders.lend(path, session.agentUserSid, mode);
										held.lent.push(path);
									};
									// Its programs may see where they are: the folder's own attributes, not what is in
									// it, without which git can't start a repository in its work folder, and a program
									// can't find the real path of where it runs.
									await lend(held.folder, "see");
									for (let name of ["tmp", "homes", "reads"]) mkdirSync(join(held.folder, name));
									await lend(join(held.folder, "tmp"), "change");
									// Lent while empty, so what is seeded in it takes the access as it is made.
									await lend(join(held.folder, "homes"), "change");
									held.homes = await seedHomes(made, join(held.folder, "homes"));
									if (launch.disk) {
										held.work = await joinPlanner({ ...launch, disk: launch.disk }, session, held);
									} else {
										// Its working directory is in it, so it is there even for a launch with no
										// repository to clone, which Windows won't start a program in otherwise.
										held.work = join(held.folder, "work");
										mkdirSync(held.work);
										await lend(held.work, "change");
										let writes = new Set([
											...launch.writable ?? [],
											...launch.agentHome ? [launch.agentHome] : [],
										]);
										for (let path of new Set([...launch.own ?? [], ...writes])) {
											await lend(path, writes.has(path) ? "change" : "read");
											await showWay(path);
										}
									}
									for (let [index, path] of (launch.reads ?? []).entries()) {
										held.projections.push(
											await checkout(path, readsFolder(held, index), session.agentUserSid),
										);
									}
									if (launch.repository) {
										held.projections.push(
											await checkout(
												launch.repository.source,
												sourceFolder(held),
												session.agentUserSid,
											),
										);
									}
								},
								admission,
								launch.kind,
								launchSignal,
							);
							launchSignal.throwIfAborted();
							if (launch.repository) await prepareRepository(launch, made, held, launchSignal);
							launchSignal.throwIfAborted();
						} catch (error) {
							// One that failed to prepare let go of its share as it let go of the rest.
							if (held) await releaseTracked(held, launch.what ?? "an agent");
							throw error;
						}
						let ready = held;
						// Keep this session tracked across the microtask handoff until start() registers it
						// in `active` or cancelReady() registers it in `releasing`.
						let handedOver = Promise.withResolvers<void>();
						preparing.add(handedOver.promise);
						let handoffDone = false;
						let finishHandoff = () => {
							if (handoffDone) return;
							handoffDone = true;
							preparing.delete(handedOver.promise);
							handedOver.resolve();
						};
						let cancelWork: Promise<void> | undefined;
						let cancelReady = () => {
							cancelWork ??= releaseTracked(ready, launch.what ?? "an agent");
							finishHandoff();
							return cancelWork;
						};
						return {
							start: () => {
								if (closing.signal.aborted) {
									background("let go of a launch's session", cancelReady());
									throw new SandboxRefused("Not run: the Windows sandbox is closing.");
								}
								try {
									let spawned = begin(launch, made, ready, admission);
									finishHandoff();
									return spawned;
								} catch (error) {
									background("let go of a launch's session", cancelReady());
									throw error;
								}
							},
							cancel: cancelReady,
						};
					})();
					preparing.add(prep);
					return (async () => {
						try {
							return await prep;
						} finally {
							preparing.delete(prep);
						}
					})();
				},
				{ session: true },
			);
		},
		/**
		 * A Planner's disk, which on Windows is a file saying where its folder is. A disk made afresh is
		 * a Planner starting afresh (its reset), so whatever its folder held goes first.
		 */
		async makeDisk(disk) {
			if (existsSync(disk)) return;
			let tree = plannerTree(disk);
			if (existsSync(tree.record)) await forgetPlanner(tree.id);
			// The disk first: a starting chopin forgets a Planner whose record names no disk.
			writeFileSync(disk, `${tree.folder}\n`);
			writeRecord(tree.record, { disk, granted: [] });
		},
		/**
		 * A Planner leaving the machine, its disk removed: its folder and group go now, not at the next
		 * start, so nothing of it is left for another launch here.
		 */
		async forgetDisk(disk) {
			let tree = plannerTree(disk);
			if (existsSync(tree.record)) await forgetPlanner(tree.id);
		},
		aiRelay,
		bridge: { command: "node.exe", args: [bridge] },
		work: WINDOWS_WORK,
		guestEnvironment: {
			HTTPS_PROXY: `http://127.0.0.1:${proxy.port}`,
			HTTP_PROXY: `http://127.0.0.1:${proxy.port}`,
			NO_PROXY,
			NODE_USE_ENV_PROXY: "1",
		},
		reached: value => hostLoopbackInGuest(value, hosts),
		allow(entry) {
			let allowed = allowedEntry(entry);
			if (allowed && !hosts.includes(allowed)) hosts.push(allowed);
		},
		close: async () => {
			clearInterval(watching);
			clearInterval(retrying);
			closing.abort(new Error("sandbox closed"));
			let activeRetry = () => trying;
			while (active.size || releasing.size || preparing.size || activeRetry()) {
				let stops = [...active.values()].map(end => end());
				let inflightRetry = activeRetry();
				await Promise.allSettled([
					...stops,
					...releasing,
					...preparing,
					...(inflightRetry ? [inflightRetry] : []),
				]);
			}
			await proxy.close();
			await aiRelay.close();
		},
	};
}

/** Where a launch sees the `index`th of the person's folders it reads. */
function readsFolder(held: Pick<Held, "folder">, index: number) {
	return join(held.folder, "reads", String(index));
}

/** Where a launch sees the git directory its repository is cloned from. */
function sourceFolder(held: Pick<Held, "folder">) {
	return join(held.folder, "source");
}

/** How often chopin tries again to end a session Windows didn't. */
export const UNENDED_RETRY_MS = 60_000;

/** How often a running launch's helper is asked whether it found a launch must end. */
export const ENDED_EVERY_MS = 2_000;

/** Whether `path` is `folder` or inside it, as Windows names them. */
function under(path: string, folder: string) {
	let between = win32.relative(folder, path);
	return between === "" || !between.startsWith("..") && !win32.isAbsolute(between);
}

/**
 * How a launch's account may open the folder it runs in (its `cwd`), without which Windows starts
 * no program there:
 * - `moved`: it is under the launch's work folder (`C:\chopin-work`) or a folder of the person's it
 *   reads, which its session has in folders of its own (`movesOf`);
 * - `lent`: it is under one of the launch's own paths, which chopin lends its account;
 * - `work`: the launch, with no repository and no disk, runs in its own work folder instead, as an
 *   agent's start check does, whose empty folder of chopin's (`checkFolder`) is none of these. No
 *   folder of the connector's own is lent to a launch to run in.
 * Undefined for any other: its session couldn't start a program there.
 */
export function runsIn(
	launch: Pick<
		Launch,
		"cwd" | "reads" | "own" | "writable" | "agentHome" | "repository" | "disk"
	>,
): "moved" | "lent" | "work" | undefined {
	let at = (folder: string) => under(launch.cwd, folder);
	if ([WINDOWS_WORK, ...launch.reads ?? []].some(at)) return "moved";
	let own = [
		...launch.own ?? [],
		...launch.writable ?? [],
		...launch.agentHome ? [launch.agentHome] : [],
	];
	if (own.some(at)) return "lent";
	if (!launch.repository && !launch.disk) return "work";
	return undefined;
}

/** The folders `launch`'s command and environment name, and where the launch has each. */
function movesOf(launch: Pick<Launch, "reads">, held: Pick<Held, "folder" | "work">): Move[] {
	return [
		[WINDOWS_WORK, held.work],
		...(launch.reads ?? []).map((path, index): Move => [path, readsFolder(held, index)]),
	];
}
