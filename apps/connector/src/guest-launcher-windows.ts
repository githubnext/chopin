import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, win32 } from "node:path";
import type { Duplex } from "node:stream";
import { background, later } from "./background";
import { type Forwarder, startForwarder } from "./guest-forwarder";
import { guestLauncher, type LaunchPlatform, Refused } from "./guest-launcher";
import { serveLanes } from "./guest-lanes";
import { windowsWorkPath } from "./guest-protocol";
import { checkOwnFolder, currentUserSid, makePrivateFolder } from "./windows-acl";
import {
	type CredentialPipe,
	credentialPipeName,
	credentialPipes,
	PipeSquatted,
} from "./windows-credential-pipe";
import { inJob, type SessionHelper, sessionHelper } from "./windows-helper";
import { installedWxcExec } from "./windows-mxc";
import { openTrustedPipe, PipeStream, trustedLocalService } from "./windows-pipe";
import { type FolderAccess, icaclsFolders } from "./windows-sandbox";
import {
	type AgentUser,
	type Session,
	sweepSessions,
	type WindowsSessions,
	windowsSessions,
	type WxcRun,
	wxcRunner,
} from "./windows-session";

/** Where a Windows guest's launcher writes down the launch ids it accepts, one folder per boot. */
export const WINDOWS_ACCEPTED_ROOT = "C:\\ProgramData\\chopin-guest\\launcher";

/** The launcher's state: its sessions' records and the lock their provisions take turns by. */
export const WINDOWS_LAUNCHER_STATE = `${WINDOWS_ACCEPTED_ROOT}\\state`;

/** Where the guest's setup installs the launcher, the bridge and MXC, which only administrators change. */
export const WINDOWS_GUEST_TOOLS = "C:\\Program Files\\Chopin\\guest";

/**
 * The pipe the guest's bridge serves lanes on, which carry the host's connections to the launcher;
 * the bridge's service, its program, and the SID of its service, which owns the pipe.
 */
export const LANE_PIPE = "\\\\.\\pipe\\chopin-guest-launcher";
export const BRIDGE_SERVICE = "ChopinGuestBridge";
export const BRIDGE_PROGRAM = `${WINDOWS_GUEST_TOOLS}\\chopin-guest-bridge.exe`;
export const BRIDGE_SID = "S-1-5-80-2474300742-88980291-1742570303-4175324640-1920377932";

/** The folder a Windows guest's launches work in, which every launch's account may change. */
export const WINDOWS_GUEST_WORK = "C:\\chopin-work";

/** How long after Windows didn't end a launch's session its end is tried again, until it ends. */
export const END_RETRY_MS = 10_000;

/**
 * The group of the guest's own every launch's account joins, which `WINDOWS_GUEST_WORK` is given to:
 * one of the Planner groups of the launcher's Chopin (`appId`), as the session helper takes no other,
 * named `chopin-<its 8 hex>-<16 hex>` as a pool machine's Planner groups are. The guest runs one
 * Planner's launches, so one fixed name does.
 */
export function windowsGuestGroup(appId: string) {
	return `${appId}-0000000000000000`;
}

/** Where Windows counts its boots: a reboot changes `BootId`, and a restored checkpoint keeps it. */
const BOOT_KEY =
	"HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Memory Management\\PrefetchParameters";

/** The guest's boot count, from what `reg query` printed of `BootId`; empty when it can't be read. */
export function windowsBootId(
	read = () =>
		execFileSync(
			win32.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe"),
			["query", BOOT_KEY, "/v", "BootId"],
			{ encoding: "utf8", windowsHide: true, timeout: 30_000 },
		),
) {
	try {
		let value = /^\s+BootId\s+REG_DWORD\s+0x([0-9a-f]{1,8})\s*$/im.exec(read())?.[1];
		return value === undefined ? "" : String(Number.parseInt(value, 16));
	} catch {
		return "";
	}
}

/**
 * Makes `path` the launcher's folder of accepted launch ids: in a folder of the launcher's own,
 * which the guest's setup made, and itself reachable by the launcher's user, SYSTEM and the
 * Administrators alone, never a link.
 */
function windowsLedger(path: string) {
	checkOwnFolder(dirname(path));
	makePrivateFolder(path, existsSync(path));
}

export type WindowsPlatformOptions = {
	/** The launcher's state folder, where its sessions are recorded. */
	state: string;
	/** The pinned `wxc-exec.exe`. */
	wxcExec: string;
	helper: SessionHelper;
	/** The loopback port the session helper relays each launch's network connections to. */
	forwarder: Forwarder;
	/** How the guest's work folder is given to the launches' group. */
	folders: FolderAccess;
	/** The guest's work folder (`WINDOWS_GUEST_WORK`). */
	work?: string;
	/** The launches' group (`windowsGuestGroup`). */
	group?: string;
	log?: (line: string) => void;
	/** Stand-ins, for tests. */
	sessions?: WindowsSessions;
	pipes?: Pick<ReturnType<typeof credentialPipes>, "serve">;
	launcherSid?: string;
	run?: WxcRun;
	agentUsers?: () => Promise<AgentUser[]>;
	boot?: () => string;
	ledger?: (path: string) => void;
	retryEndMs?: number;
};

/** What one launch holds while it runs, to be let go of once, however it ends. */
type Held = {
	session: Session;
	/** Made for its credentials, ahead of its start, which signs it in. */
	prepared: boolean;
	/** Whether the helper ends it when this launcher exits (`endWithOwner`), once it started. */
	watched?: boolean;
	/** The Windows session the helper signed it into, its credentials' one reader's, once known. */
	sessionId?: number;
	/** Whether its account joined the launches' group or has a network, for the helper to take back. */
	attached: boolean;
	/** Settles once its session ended and what the helper gave it was taken back. */
	ending?: Promise<void>;
	/** The next try of an end that failed, while one is waiting. */
	retry?: ReturnType<typeof later>;
};

/**
 * A Windows guest's: each launch runs as a Windows pool machine runs one, in an MXC isolation
 * session of its own with an account of its own, which joins the guest's launches' group (given the
 * guest's work folder) before it signs in. Its only way out is the session helper's relay to the
 * guest's loopback forwarder, which sends its connections on to the host's proxy its start named;
 * a launch started without one reaches nothing. Any signal ends its session, every process of it,
 * and its end lets its session, network and account go; a session Windows didn't end is tried again
 * until it ends. Before the first launch starts, everything an earlier launcher of this guest left is
 * ended, or nothing starts. It keeps no credentials yet, and the guest's identity is set before it
 * starts.
 */
export function windowsPlatform(options: WindowsPlatformOptions): LaunchPlatform {
	let { state, helper, forwarder, folders } = options;
	let sessions = options.sessions ?? windowsSessions({ state, wxcExec: options.wxcExec });
	let run = options.run ?? wxcRunner(options.wxcExec);
	let work = options.work ?? WINDOWS_GUEST_WORK;
	let group = options.group ?? windowsGuestGroup(sessions.appId);
	let held = new Map<string, Held>();
	/** The work folder, given to the launches' group once, the first time a launch joins it. */
	let lent: Promise<void> | undefined;
	/** Each launch's credential pipes, by name, until the launch is forgotten. */
	let credentials = new Map<string, Map<string, CredentialPipe>>();
	/** The account each launch's credential pipes were made for, its only reader. */
	let credentialAccount = new Map<string, string>();
	/**
	 * Refuses `id`'s credentials to `session`'s account where they were made for another: a start that
	 * failed let its first account go, and the pipes' security names it alone.
	 */
	let sameAccount = (id: string, session: Session) => {
		let made = credentialAccount.get(id);
		if (made !== undefined && made !== session.agentUserSid) {
			throw new Refused(
				"ended",
				`Launch ${id}'s credentials were made for an account its failed start let go; forget it and launch it anew.`,
			);
		}
	};
	let pipes = options.pipes;
	/** Whether the session helper ends a launch when this launcher exits, as it said at the start. */
	let watching = false;
	/** Each launch's session, made and joined to the launches' group, ready to sign in, once. */
	let readying = new Map<string, Promise<Held>>();
	/**
	 * Each launch's start and credential changes, one at a time in the order asked, so a start, a put,
	 * a remove and its forget never cross: what one checks stays so until it's done.
	 */
	let turns = new Map<string, Promise<unknown>>();
	let inTurn = <T>(id: string, step: () => Promise<T>): Promise<T> => {
		let run = (turns.get(id) ?? Promise.resolve()).catch(() => {}).then(step);
		turns.set(id, run);
		background(
			`let launch ${id}'s next change go`,
			run.catch(() => {}).then(() => {
				if (turns.get(id) === run) turns.delete(id);
			}),
		);
		return run;
	};
	let ready = (id: string) => {
		let pending = readying.get(id);
		if (pending) return pending;
		let made = (async () => {
			// A session an earlier start of this id couldn't undo is ended first, or nothing starts.
			let leftover = held.get(id);
			if (leftover) await end(id, leftover);
			let session = await sessions.provision();
			let fresh: Held = { session, prepared: true, attached: false };
			held.set(id, fresh);
			try {
				// A member before it signs in: membership enters an account's token only then.
				fresh.attached = true;
				let sid = await helper.join({
					agentUserName: session.agentUserName,
					appId: sessions.appId,
					group,
				});
				lent ??= folders.lend(work, sid, "change").catch(error => {
					lent = undefined;
					throw error;
				});
				await lent;
				return fresh;
			} catch (error) {
				// One that couldn't be ended stays held: this id's next start, or its forget, ends it.
				await end(id, fresh).catch(() => {});
				throw error;
			}
		})();
		readying.set(id, made);
		// One that failed is made again for the next start or put; the caller hears why.
		background(`forget launch ${id}'s failed session`, made.catch(() => readying.delete(id)));
		return made;
	};
	/**
	 * Ends `id`'s session, then takes back what the helper gave it, once. One that failed is tried
	 * again every `END_RETRY_MS` until it ends, whoever asked for it, and sooner when asked again.
	 */
	let end = (id: string, launch: Held): Promise<void> =>
		launch.ending ??= (async () => {
			clearTimeout(launch.retry);
			launch.retry = undefined;
			forwarder.drop(id);
			await sessions.end(launch.session, async () => {
				if (!launch.attached) return;
				await helper.detach(launch.session.agentUserName);
				launch.attached = false;
			});
			held.delete(id);
			readying.delete(id);
		})().catch(error => {
			launch.ending = undefined;
			launch.retry ??= later(
				`end launch ${id}'s session again`,
				options.retryEndMs ?? END_RETRY_MS,
				() => {
					launch.retry = undefined;
					return end(id, launch);
				},
			);
			launch.retry.unref?.();
			throw error;
		});
	return {
		boot: options.boot ?? (() => windowsBootId()),
		reseeds: () => false,
		ledger: options.ledger ?? windowsLedger,
		workPath: windowsWorkPath,
		async prepare() {
			// Complete, or nothing starts: a session it left may still run.
			await sweepSessions({
				state,
				run,
				complete: true,
				...options.agentUsers ? { agentUsers: options.agentUsers } : {},
			});
			await helper.sweep();
			watching = (await helper.endsWithOwner?.()) === true;
		},
		start: request =>
			inTurn(request.launch, async () => {
				let launch = await ready(request.launch);
				launch.prepared = false;
				let { session } = launch;
				sameAccount(request.launch, session);
				try {
					let agentUserName = session.agentUserName;
					await sessions.start(session);
					// Without a proxy, a secret the forwarder never holds: every connection is refused.
					let secret = request.proxy
						? forwarder.add(request.launch, request.proxy)
						: randomBytes(32).toString("base64url");
					// It ends with this launcher, as a Linux guest's launches end with theirs, where the helper
					// says it can; one that can't takes no such ask, and its launches start without credentials.
					let attached = await helper.attach({
						agentUserName,
						appId: sessions.appId,
						proxyPort: forwarder.port,
						secret,
						...watching ? { endWithOwner: true } : {},
					});
					launch.watched = attached.endsWithOwner === true;
					let mine = credentials.get(request.launch);
					// A credential's reader must never outlive the launcher that holds the credential's name,
					// nor read it from another session than the launch's.
					if (mine?.size && !launch.watched) {
						throw new Refused(
							"not-watched",
							`The session helper won't end launch ${request.launch} when this launcher exits, so it doesn't start with credentials.`,
						);
					}
					if (mine?.size && attached.sessionId === undefined) {
						throw new Refused(
							"not-watched",
							`The session helper didn't say which Windows session launch ${request.launch} runs in, so it doesn't start with credentials.`,
						);
					}
					launch.sessionId = attached.sessionId;
					// Its readers are its session's before it runs, which may read them at once.
					if (launch.sessionId !== undefined) {
						await Promise.all(
							[...mine?.values() ?? []].map(pipe => pipe.session(launch.sessionId!)),
						);
					}
					let child = sessions.exec(session, {
						...inJob(attached.job, request.argv, request.env),
						cwd: request.cwd,
						stdin: request.stdin,
					});
					// A process that exits before reading all of its stdin makes writes fail: they are dropped.
					child.stdin?.on("error", () => {});
					child.on("error", () => {});
					await new Promise<void>((resolve, reject) => {
						child.once("spawn", resolve);
						child.once("error", reject);
					});
					return child;
				} catch (error) {
					// One that couldn't be ended stays held: this id's next start, or its forget, ends it.
					readying.delete(request.launch);
					await end(request.launch, launch).catch(() => {});
					throw error;
				}
			}),
		signal(id) {
			let launch = held.get(id);
			if (launch) background(`end launch ${id}'s session`, end(id, launch));
		},
		// In turn too: a put still making its session has made it by then, and it is ended with the rest.
		release: id =>
			inTurn(id, async () => {
				let launch = held.get(id);
				if (launch) await end(id, launch);
			}),
		credentials: false,
		keeper: {
			put: (id, name, data) =>
				inTurn(id, async () => {
					if (!watching) {
						throw new Refused(
							"not-tmpfs",
							"This guest's session helper doesn't end a launch when its launcher exits, so the launcher keeps no credentials.",
						);
					}
					let launch = await ready(id);
					sameAccount(id, launch.session);
					if (!launch.prepared && (!launch.watched || launch.sessionId === undefined)) {
						throw new Refused(
							"not-watched",
							`The session helper won't end launch ${id} when this launcher exits, or didn't say which Windows session it runs in, so it gets no credentials.`,
						);
					}
					let mine = credentials.get(id) ?? new Map<string, CredentialPipe>();
					credentials.set(id, mine);
					let pipe = mine.get(name);
					if (pipe) {
						await pipe.set(data);
						return pipe.path;
					}
					pipes ??= credentialPipes({
						launcher: options.launcherSid ?? currentUserSid(),
						...options.log ? { log: options.log } : {},
					});
					try {
						pipe = await pipes.serve({
							name: credentialPipeName(),
							reader: launch.session.agentUserSid,
							value: data,
							// A pipe that can't listen again ends the launch, whose reader then waits on it no more;
							// its name stays the launcher's until the launch is forgotten.
							stuck: () => {
								options.log?.(
									`launch ${id}'s credential pipe ${name} can't listen again; the launch ends`,
								);
								let ending = held.get(id);
								if (ending) {
									background(`end launch ${id}, whose credential pipe is stuck`, end(id, ending));
								}
							},
						});
					} catch (error) {
						if (error instanceof PipeSquatted) throw new Refused("pipe-squatted", error.message);
						throw error;
					}
					// Kept for the launch before anything else is awaited, so its forget always finds it.
					mine.set(name, pipe);
					credentialAccount.set(id, launch.session.agentUserSid);
					// Started already: its readers are its session's from now on.
					if (launch.sessionId !== undefined) await pipe.session(launch.sessionId);
					return pipe.path;
				}),
			remove: (id, name) =>
				inTurn(id, async () => {
					let pipe = credentials.get(id)?.get(name);
					// Its name stays the launch's while it runs: withdrawn, it serves nothing from the answer on.
					await pipe?.set(Buffer.alloc(0));
					return !!pipe;
				}),
			forget: id =>
				inTurn(id, async () => {
					await Promise.all([...credentials.get(id)?.values() ?? []].map(pipe => pipe.close()));
					credentials.delete(id);
					credentialAccount.delete(id);
				}),
		},
	};
}

/** A lane to the guest's bridge, opened once its server is the bridge's service, as the bridge runs. */
export async function openBridgeLane(): Promise<Duplex> {
	let handle = openTrustedPipe(
		LANE_PIPE,
		BRIDGE_SERVICE,
		server => trustedLocalService(server, BRIDGE_PROGRAM, BRIDGE_SID),
	);
	return new PipeStream(handle);
}

if (import.meta.main) {
	// It serves with no arguments; any argument is a mistake, which never serves where it was run.
	if (process.argv.length > 2) {
		console.error("chopin-guest-launcher takes no arguments.");
		process.exit(2);
	}
	let wxcExec = installedWxcExec(WINDOWS_GUEST_TOOLS, "x64");
	if (!wxcExec) {
		console.error(
			`chopin-guest-launcher: the pinned wxc-exec.exe isn't in ${WINDOWS_GUEST_TOOLS}, so no launch can start.`,
		);
		process.exit(1);
	}
	let forwarder = await startForwarder();
	let launcher = guestLauncher({
		accepted: WINDOWS_ACCEPTED_ROOT,
		log: line => console.error(line),
		platform: windowsPlatform({
			state: WINDOWS_LAUNCHER_STATE,
			wxcExec,
			helper: sessionHelper(),
			forwarder,
			folders: icaclsFolders(),
			// What its credential pipes serve and refuse goes in its log too.
			log: line => console.error(line),
		}),
	});
	serveLanes({ open: openBridgeLane, serve: launcher.serve, log: line => console.error(line) });
}
