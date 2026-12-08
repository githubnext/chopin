import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { PassThrough } from "node:stream";
import type { Downloader } from "./images";
import type { AgentSize } from "@chopin/protocol/connector";
import { type ResourcePool, resourcePool } from "./resources";
import { type Launch, OutOfMemory, type Sandbox } from "./sandbox";
import { HelperRefused, type SessionHelper } from "./windows-helper";
import {
	createWindowsSandbox,
	ENDED_ASK_MS,
	expandImage,
	relocate,
	runsIn,
} from "./windows-sandbox";
import {
	type AgentUser,
	appIdFor,
	type Session,
	type WindowsSessions,
	type WxcRun,
} from "./windows-session";
import { windowsChopinRoot, type WindowsToolsStore } from "./windows-tools";

const moves: Array<[string, string]> = [
	["C:\\chopin-work", "C:\\ProgramData\\chopin-1\\launches\\ab\\work"],
	["C:\\Users\\ada\\src\\shop", "C:\\ProgramData\\chopin-1\\launches\\ab\\reads\\0"],
];

test("expandImage replaces whole-path and flag/NAME-value {image} arguments inside imageRoot", () => {
	let root = "C:\\ProgramData\\chopin-939bbdde\\tools\\ready\\fd6605285ed2c1a0";
	expect(expandImage("{image}", root)).toBe(root);
	expect(expandImage("{image}\\node_modules\\@scope\\pkg", root)).toBe(
		`${root}\\node_modules\\@scope\\pkg`,
	);
	expect(expandImage("{image}/node_modules/@scope/pkg", root)).toBe(
		`${root}\\node_modules\\@scope\\pkg`,
	);
	expect(expandImage("--ext={image}/pkg", root)).toBe(`--ext=${root}\\pkg`);
	expect(expandImage("--ext={image}/plugins/. cache/extension.mjs", root)).toBe(
		`--ext=${root}\\plugins\\. cache\\extension.mjs`,
	);
	expect(expandImage("NAME={image}/plugins/. cache/extension.mjs", root)).toBe(
		`NAME=${root}\\plugins\\. cache\\extension.mjs`,
	);
	expect(expandImage("{image}/plugins/. cache/extension.mjs", root)).toBe(
		`${root}\\plugins\\. cache\\extension.mjs`,
	);
	expect(expandImage("{image}\\. hidden\\file", root)).toBe(`${root}\\. hidden\\file`);
	// Marker-first opaque values (embedded URLs, shell ops, invalid components, non-flag prefixes) stay unchanged.
	for (
		let untouched of [
			"{image}/a.js https://example.com",
			"--ext={image}/a.js https://example.com",
			"node {image}/a.js https://example.com",
			"{image}/first.js {image}/second.js",
			"label@host={image}/file",
			"1+2={image}/pkg",
			"--={image}/pkg",
			"not a flag={image}/pkg",
			"{image}/a.js | cat",
			"{image}/a<b",
			"{image}/bad./x",
			"{image}/bad /x",
			"{image}/CON/x",
			"{image}//a",
			"{image}\\..\\escape",
			"{image}/../escape",
			"{image}\\My Folder\\..\\..\\escape",
			"{image}\\. ..\\..\\..\\escape",
			"{image}\\. \\..\\..\\escape",
			"{images}\\pkg",
			"foo\\{image}",
			"{IMAGE}\\pkg",
		]
	) {
		expect(expandImage(untouched, root)).toBe(untouched);
	}
	expect(expandImage("{image}\\pkg", "")).toBe("{image}\\pkg");
});

test("a launch's command and environment name its folders where the launch has them", () => {
	expect(relocate("C:\\chopin-work\\shop", moves)).toBe(
		"C:\\ProgramData\\chopin-1\\launches\\ab\\work\\shop",
	);
	expect(relocate("c:/chopin-work/shop/src", moves)).toBe(
		"C:\\ProgramData\\chopin-1\\launches\\ab\\work\\shop\\src",
	);
	expect(relocate("C:\\Users\\ada\\src\\shop", moves)).toBe(
		"C:\\ProgramData\\chopin-1\\launches\\ab\\reads\\0",
	);
	expect(relocate("--cwd=C:\\chopin-work\\shop --checkout C:\\Users\\ada\\src\\shop\\.git", moves))
		.toBe(
			"--cwd=C:\\ProgramData\\chopin-1\\launches\\ab\\work\\shop --checkout C:\\ProgramData\\chopin-1\\launches\\ab\\reads\\0\\.git",
		);
});

test("a folder whose name only starts the same, and other values, stay as they are", () => {
	expect(relocate("C:\\Users\\ada\\src\\shopping\\x", moves)).toBe(
		"C:\\Users\\ada\\src\\shopping\\x",
	);
	expect(relocate("C:\\chopin-workers", moves)).toBe("C:\\chopin-workers");
	expect(relocate("https://github.com/acme/shop.git", moves)).toBe(
		"https://github.com/acme/shop.git",
	);
	expect(relocate("", moves)).toBe("");
});

type Log = string[];

function fakeSessions(
	log: Log,
	ends: {
		fail?: string;
		failStop?: string;
		failStopCount?: { left: number; message: string };
		running?: boolean;
		/** What a launch's repository's preparing in its session says as it fails. */
		prepareFails?: string;
		/** Windows refuses to run the launch's own program at once. */
		execThrows?: string;
		/** A launch's repository's preparing never ends, as a hung git would. */
		prepareHangs?: boolean;
		/** Each launch's environment, as its session is given it. */
		environments?: Record<string, string | undefined>[];
	} = {},
) {
	let made = 0;
	let alive = new Map<string, () => void>();
	return {
		appId: "chopin-0a1b2c3d",
		async provision() {
			made++;
			let session = {
				id: made.toString(16).padStart(16, "0"),
				sandboxId: `iso:${made}`,
				agentUserName: `A${made}-B${made}`,
				agentUserSid: `S-1-5-21-1-2-3-${1000 + made}`,
			};
			log.push(`provision ${session.agentUserName}`);
			return session;
		},
		async start(session: Session) {
			log.push(`start ${session.agentUserName}`);
		},
		exec(
			session: Session,
			launch: { command: string[]; cwd: string; env: Record<string, string | undefined> },
		) {
			ends.environments?.push(launch.env);
			let there = existsSync(launch.cwd.replaceAll("\\", "/"));
			log.push(`exec ${session.agentUserName} in ${launch.cwd}${there ? "" : " (missing)"}`);
			let launched = launch.env.CHOPIN_LAUNCH;
			log.push(
				`run ${launch.command.join(" ")}${
					launched ? ` with ${(JSON.parse(launched) as string[]).join(" ")}` : ""
				}`,
			);
			let repository = launch.env.CHOPIN_GUEST_REPOSITORY;
			if (repository) {
				log.push(`prepare ${repository} from ${launch.env.CHOPIN_GUEST_SOURCE}`);
				// As the session's git would, unless it fails.
				if (!ends.prepareFails) mkdirSync(repository.replaceAll("\\", "/"), { recursive: true });
			} else {
				log.push(`env CHOPIN_CHECKOUT=${launch.env.CHOPIN_CHECKOUT}`);
				if (ends.execThrows) throw new Error(ends.execThrows);
			}
			let failing = !!repository && !!ends.prepareFails;
			let child = Object.assign(new EventEmitter(), {
				stdin: null,
				stdout: new PassThrough(),
				stderr: new PassThrough(),
				pid: 9_999_999,
				exitCode: null as number | null,
				signalCode: null,
				kill: () => {
					log.push(`kill ${launch.command.join(" ")}`);
					return true;
				},
			});
			let exit = () => {
				let code = failing ? 1 : 0;
				if (failing) child.stderr.write(`${ends.prepareFails}\n`);
				child.exitCode = code;
				child.emit("exit", code, null);
				child.stdout.end();
				child.stderr.end();
				child.emit("close", code, null);
			};
			setTimeout(() => {
				child.emit("spawn");
				// One that runs until its session stops, or one that ends at once.
				if (ends.running && !repository) alive.set(session.agentUserName, exit);
				else if (!(repository && ends.prepareHangs)) exit();
			}, 5);
			return child;
		},
		async end(session: Session, stopped?: () => Promise<void>) {
			log.push(`stop ${session.agentUserName}`);
			// As the real one: a session Windows won't stop goes no further.
			if (ends.failStopCount && ends.failStopCount.left > 0) {
				ends.failStopCount.left--;
				throw new Error(ends.failStopCount.message);
			}
			if (ends.failStop) throw new Error(ends.failStop);
			alive.get(session.agentUserName)?.();
			alive.delete(session.agentUserName);
			await stopped?.();
			if (ends.fail) throw new Error(ends.fail);
			log.push(`deprovision ${session.agentUserName}`);
		},
	} as unknown as WindowsSessions;
}

const LAUNCHER = "C:\\Program Files\\Chopin\\chopin-session-helper.exe";

/** What the stand-in helper says of the launches it found must end, by agent account. */
type Ended = Map<string, { reason: string; outOfMemory: boolean }>;

/**
 * A stand-in helper that logs. `old`: it refuses a launch's kind, as one older than a pool that
 * shares one budget does.
 */
function fakeHelper(
	log: Log,
	ended: Ended = new Map(),
	old = false,
	answering?: () => Promise<void>,
	detaching?: () => Promise<void>,
	onAttach?: () => void | Promise<void>,
): SessionHelper {
	return {
		async ended() {
			log.push("asked what ended");
			await answering?.();
			log.push("answered what ended");
			return ended;
		},
		async attach(request) {
			if (request.memoryMib === undefined) {
				log.push(`attach ${request.agentUserName}`);
				let wait = onAttach?.();
				if (wait) await wait;
				return { compartment: 2 };
			}
			if (old && request.kind) {
				log.push(`refuse ${request.agentUserName}'s kind`);
				throw new HelperRefused("malformed", "The request isn't one the helper reads.");
			}
			log.push(
				`attach ${request.agentUserName} at ${request.memoryMib} MiB ${request.cpus} CPUs${
					request.kind ? ` as ${request.kind}` : ""
				}`,
			);
			let wait = onAttach?.();
			if (wait) await wait;
			return {
				compartment: 2,
				job: { name: `Global\\chopin-launch-${request.agentUserName}`, launcher: LAUNCHER },
			};
		},
		async pool() {
			return { memoryUsed: 0, launches: 0, sharedBudget: false };
		},
		async join(request) {
			log.push(`join ${request.agentUserName} ${request.group}`);
			return "S-1-5-21-1-2-3-9000";
		},
		async drop(group) {
			log.push(`drop ${group}`);
		},
		async detach(agentUserName) {
			log.push(`detach-start ${agentUserName}`);
			await detaching?.();
			log.push(`detach ${agentUserName}`);
		},
		async sweep() {
			return [];
		},
		async status() {
			return "test";
		},
		async probe() {},
	};
}

let made: string[] = [];
let sandboxes: Sandbox[] = [];
afterEach(async () => {
	for (let sandbox of sandboxes.splice(0)) await sandbox.close();
	for (let folder of made.splice(0)) rmSync(folder, { recursive: true, force: true });
});

/** A sandbox on this machine's temporary folder, every Windows part of it a stand-in that logs. */
async function sandboxFor(
	log: Log,
	options: {
		fail?: string;
		failStop?: string;
		failStopCount?: { left: number; message: string };
		running?: boolean;
		prepareFails?: string;
		execThrows?: string;
		prepareHangs?: boolean;
		ended?: Ended;
		/** The helper refuses a launch's kind, as an older one does. */
		oldHelper?: boolean;
		/** What the helper waits for before it says what ended. */
		answering?: () => Promise<void>;
		/** What the helper waits for before finishing detach. */
		detaching?: () => Promise<void>;
		/** Runs right as helper.attach is in flight. */
		onAttach?: () => void | Promise<void>;
		unended?: (what: string, why: string) => void;
		base?: string;
		/** Folders whose next lend fails, as one cut short would. */
		lendFails?: Set<string>;
		/** Folders of the test's that aren't its user's own: a link, say. */
		notOwn?: Set<string>;
		/** The size the pool lets each launch in with, as the real one does; none, as a stand-in. */
		size?: AgentSize;
		/** What `wxc-exec` answers a sweep; success unless said. */
		run?: WxcRun;
		agentUsers?: () => Promise<AgentUser[]>;
		/** How often a session Windows didn't end is tried again; a minute unless said. */
		retryEndMs?: number;
		/** The machine's pool, a real one; a stand-in that logs unless said. */
		pool?: ResourcePool;
		mxc?: { version: string; sha256: string };
		environments?: Record<string, string | undefined>[];
		toolsRoot?: string;
	} = {},
) {
	let base = options.base ?? mkdtempSync(join(tmpdir(), "chopin-windows-sandbox-"));
	made.push(base);
	let directory = join(base, "state");
	let programData = join(base, "ProgramData");
	let toolsRoot = options.toolsRoot ?? base;
	let tools = {
		ready: async () => new Map(),
		has: () => true,
		found: () => undefined,
		tools: async () => ({ key: "k", root: toolsRoot, path: [], environment: {}, homes: {} }),
		keys: () => ["k"],
	} as unknown as WindowsToolsStore;
	let sandbox = await createWindowsSandbox({
		directory,
		server: "https://chopin.example",
		recipes: new Map(),
		pool: options.pool ?? {
			admit: async ({ kind, what }: { kind: string; what?: string }) => {
				log.push(`admit ${kind} ${what}`);
				return {
					...options.size ? { size: options.size } : {},
					booted() {
						log.push("booted");
					},
					ended() {
						log.push(`share of ${what} ended`);
					},
				};
			},
			hold(kind: string, memoryMib: number) {
				log.push(`hold ${kind} ${memoryMib} MiB`);
				return () => log.push(`release ${kind} ${memoryMib} MiB`);
			},
			applied: () => ({
				agentMemoryMib: 2048,
				sizes: {
					planner: { processors: 2, memoryMib: 8192 },
					build: { processors: 2, memoryMib: 4096 },
				},
			}),
		} as unknown as ResourcePool,
		wxcExec: "wxc-exec.exe",
		...options.mxc ? { mxc: options.mxc } : {},
		download: (() => {}) as unknown as Downloader,
		helper: fakeHelper(
			log,
			options.ended,
			options.oldHelper,
			options.answering,
			options.detaching,
			options.onAttach,
		),
		sessions: fakeSessions(log, options),
		tools,
		folders: {
			async own(folder, there) {
				log.push(`own ${folder}${there ? " (may be there)" : ""}`);
				if (!there && existsSync(folder)) throw new Error(`${folder} is there already`);
				mkdirSync(folder, { recursive: true });
			},
			async lend(folder, sid, mode) {
				log.push(`lend ${folder} ${sid} ${mode}`);
				if (options.lendFails?.delete(folder)) throw new Error(`icacls ${folder} failed`);
			},
			async take(folder, sid) {
				log.push(`take ${folder} ${sid}`);
			},
			// The test's folders are its user's own, and those it is in another's.
			async show(folder) {
				log.push(`show ${folder}`);
				return folder.startsWith(base) && !options.notOwn?.has(folder);
			},
		},
		checkout: async (folder, at) => {
			log.push(`project ${folder}`);
			mkdirSync(at, { recursive: true });
			return {
				async stop() {
					log.push(`unproject ${folder}`);
					rmSync(at, { recursive: true, force: true });
				},
			};
		},
		programData,
		run: options.run ?? (async () => ({ code: 0, stdout: "", stderr: "" })),
		agentUsers: options.agentUsers ?? (async () => []),
		...options.retryEndMs ? { retryEndMs: options.retryEndMs } : {},
		probe: async pid => pid === process.pid ? { id: "this chopin", at: 0 } : undefined,
		...options.unended ? { unended: options.unended } : {},
	});
	sandboxes.push(sandbox);
	let root = windowsChopinRoot(directory, programData);
	return {
		sandbox,
		base,
		directory,
		launches: join(root, "launches"),
		planners: join(root, "planners"),
	};
}

function plannerLaunch(base: string, checkout: string): Launch {
	return {
		kind: "planner",
		what: "the Planner of Shop",
		command: ["atomic", "acp"],
		cwd: "C:\\chopin-work\\shop",
		env: { CHOPIN_CHECKOUT: checkout },
		stdin: "ignore",
		reads: [checkout],
		repository: { source: join(checkout, ".git"), path: "C:\\chopin-work\\shop", dissociate: true },
		own: [join(base, "shop.tokens")],
		disk: join(base, "shop.disk"),
	};
}

function ran(sandbox: Sandbox, launch: Launch) {
	let spawned = sandbox.spawn(launch);
	return new Promise<void>(resolve => spawned.once("close", () => resolve()));
}

test("a Planner's launches join its group before they sign in, and its folder is given to the group once", async () => {
	let log: Log = [];
	let { sandbox, base, planners } = await sandboxFor(log);
	let checkout = join(base, "Users", "ada", "shop");
	let launch = plannerLaunch(base, checkout);
	await sandbox.makeDisk!(launch.disk!);
	await ran(sandbox, launch);
	await ran(sandbox, launch);
	for (let account of ["A1-B1", "A2-B2"]) {
		let at = (line: string) => log.indexOf(line);
		expect(
			at(`join ${account} chopin-0a1b2c3d-${readFileSync(launch.disk!, "utf8").trim().slice(-16)}`),
		)
			.toBeLessThan(at(`start ${account}`));
		// Its session stops, then the helper takes back its network and groups, then its account goes,
		// and only then its view of the person's checkout.
		expect(at(`stop ${account}`)).toBeLessThan(at(`detach ${account}`));
		expect(at(`detach ${account}`)).toBeLessThan(at(`deprovision ${account}`));
	}
	expect(log.lastIndexOf(`unproject ${checkout}`)).toBeGreaterThan(
		log.indexOf("deprovision A2-B2"),
	);
	let tree = readFileSync(launch.disk!, "utf8").trim();
	expect(tree.startsWith(planners)).toBe(true);
	expect(log.filter(line => line === `lend ${tree} S-1-5-21-1-2-3-9000 change`)).toHaveLength(1);
	expect(log.filter(line => line === `lend ${join(base, "shop.tokens")} S-1-5-21-1-2-3-9000 read`))
		.toHaveLength(1);
	// The launch reads the checkout where it is shown to it, and works in the Planner's folder.
	expect(log).toContain(`exec A1-B1 in ${win32.join(tree, "work", "shop")}`);
	expect(log.find(line => line.startsWith("env CHOPIN_CHECKOUT="))).toMatch(
		/launches[\\/]0+1[\\/]reads[\\/]0$/,
	);
});

test("a Planner started afresh gets a new folder and group; a forgotten one's go at the next start", async () => {
	let log: Log = [];
	let { sandbox, base } = await sandboxFor(log);
	let launch = plannerLaunch(base, join(base, "shop"));
	await sandbox.makeDisk!(launch.disk!);
	await ran(sandbox, launch);
	let tree = readFileSync(launch.disk!, "utf8").trim();
	let group = `chopin-0a1b2c3d-${tree.slice(-16)}`;
	expect(existsSync(tree)).toBe(true);
	// Its disk made again: what its folder held, and its group, go first.
	rmSync(launch.disk!);
	await sandbox.makeDisk!(launch.disk!);
	expect(log.filter(line => line === `drop ${group}`)).toHaveLength(1);
	expect(existsSync(tree)).toBe(false);
	await sandbox.makeDisk!(launch.disk!);
	expect(log.filter(line => line === `drop ${group}`)).toHaveLength(1);
	await ran(sandbox, launch);
	expect(existsSync(tree)).toBe(true);
	// Its disk gone, as when its Planner is forgotten: the next chopin to start drops both.
	rmSync(launch.disk!);
	log.length = 0;
	await sandboxFor(log, { base });
	expect(log).toContain(`drop ${group}`);
	expect(existsSync(tree)).toBe(false);
});

test("a Planner that leaves the machine has its folder, its group and its group's grants go at once", async () => {
	let log: Log = [];
	let { sandbox, base, planners } = await sandboxFor(log);
	let launch = plannerLaunch(base, join(base, "shop"));
	await sandbox.makeDisk!(launch.disk!);
	await ran(sandbox, launch);
	let tree = readFileSync(launch.disk!, "utf8").trim();
	let group = `chopin-0a1b2c3d-${tree.slice(-16)}`;
	let tokens = join(base, "shop.tokens");
	// Its disk removed as it leaves, its folder forgotten then, not at the next start.
	rmSync(launch.disk!);
	log.length = 0;
	await sandbox.forgetDisk!(launch.disk!);
	let at = (line: string) => log.indexOf(line);
	expect(at(`take ${tokens} S-1-5-21-1-2-3-9000`)).toBeGreaterThan(-1);
	expect(at(`take ${tree} S-1-5-21-1-2-3-9000`)).toBeGreaterThan(-1);
	expect(at(`take ${tokens} S-1-5-21-1-2-3-9000`)).toBeLessThan(at(`drop ${group}`));
	expect(existsSync(tree)).toBe(false);
	expect(existsSync(join(planners, `${tree.slice(-16)}.json`))).toBe(false);
	// Nothing is left for the next start, nor for a second forgetting.
	log.length = 0;
	await sandbox.forgetDisk!(launch.disk!);
	await sandboxFor(log, { base });
	expect(log).not.toContain(`drop ${group}`);
});

test("a Planner started afresh, or forgotten, has its group's grants taken back before the group goes", async () => {
	let log: Log = [];
	let { sandbox, base } = await sandboxFor(log);
	let launch = plannerLaunch(base, join(base, "shop"));
	await sandbox.makeDisk!(launch.disk!);
	await ran(sandbox, launch);
	let tree = readFileSync(launch.disk!, "utf8").trim();
	let group = `chopin-0a1b2c3d-${tree.slice(-16)}`;
	let tokens = join(base, "shop.tokens");
	// A launch of it a dead chopin left, not swept yet, still holds the group in its token: what the
	// group was given outside the Planner's folder is taken from it before the group is deleted.
	let taken = () => {
		let at = (line: string) => log.indexOf(line);
		expect(at(`take ${tokens} S-1-5-21-1-2-3-9000`)).toBeGreaterThan(-1);
		expect(at(`take ${tree} S-1-5-21-1-2-3-9000`)).toBeGreaterThan(-1);
		expect(at(`take ${tokens} S-1-5-21-1-2-3-9000`)).toBeLessThan(at(`drop ${group}`));
	};
	rmSync(launch.disk!);
	log.length = 0;
	await sandbox.makeDisk!(launch.disk!);
	taken();
	await ran(sandbox, launch);
	rmSync(launch.disk!);
	log.length = 0;
	await sandboxFor(log, { base });
	taken();
});

test("what a Planner's group is given is recorded before it is given, and given again if that was cut short", async () => {
	for (let afresh of [true, false]) {
		let log: Log = [];
		let { base } = await sandboxFor(log);
		let tokens = join(base, "shop.tokens");
		let { sandbox } = await sandboxFor(log, { base, lendFails: new Set([tokens]) });
		let launch = plannerLaunch(base, join(base, "shop"));
		await sandbox.makeDisk!(launch.disk!);
		// Cut short, as by a chopin that died giving it.
		await ran(sandbox, launch);
		if (afresh) {
			// Started afresh, the group has it taken back anyway.
			rmSync(launch.disk!);
			await sandbox.makeDisk!(launch.disk!);
			expect(log).toContain(`take ${tokens} S-1-5-21-1-2-3-9000`);
		} else {
			// The next launch gives it again.
			await ran(sandbox, launch);
			expect(log.filter(line => line === `lend ${tokens} S-1-5-21-1-2-3-9000 read`)).toHaveLength(
				2,
			);
		}
	}
});

test("a starting chopin forgets no Planner whose disk another chopin holds, nor one whose record it can't read", async () => {
	let log: Log = [];
	let { sandbox, base, planners } = await sandboxFor(log);
	let launch = plannerLaunch(base, join(base, "shop"));
	await sandbox.makeDisk!(launch.disk!);
	await ran(sandbox, launch);
	let tree = readFileSync(launch.disk!, "utf8").trim();
	let group = `chopin-0a1b2c3d-${tree.slice(-16)}`;
	// Another chopin is resetting this Planner: it holds its disk, and has removed it for the moment.
	rmSync(launch.disk!);
	writeFileSync(`${launch.disk!}.held`, String(process.ppid));
	log.length = 0;
	await sandboxFor(log, { base });
	expect(log).not.toContain(`drop ${group}`);
	expect(existsSync(tree)).toBe(true);
	// Nor one whose record is being written, which can't be read for the moment.
	rmSync(`${launch.disk!}.held`);
	writeFileSync(join(planners, `${tree.slice(-16)}.json`), '{"disk":');
	await sandboxFor(log, { base });
	expect(log).not.toContain(`drop ${group}`);
	// Once no chopin holds its disk and its record says the disk is gone, it is forgotten.
	writeFileSync(
		join(planners, `${tree.slice(-16)}.json`),
		JSON.stringify({ disk: launch.disk, granted: [] }),
	);
	await sandboxFor(log, { base });
	expect(log).toContain(`drop ${group}`);
	expect(existsSync(tree)).toBe(false);
});

test("a chopin that starts removes only the folders of launches recorded as ended", async () => {
	let log: Log = [];
	let { base, directory, launches } = await sandboxFor(log);
	let gone = join(launches, "00000000000000aa");
	let live = join(launches, "00000000000000bb");
	mkdirSync(join(gone, "tmp"), { recursive: true });
	mkdirSync(join(live, "tmp"), { recursive: true });
	// The session of `live` belongs to a chopin that still runs, sharing this state directory.
	mkdirSync(join(directory, "windows", "sessions"), { recursive: true });
	writeFileSync(
		join(directory, "windows", "sessions", "00000000000000bb.json"),
		JSON.stringify({
			id: "00000000000000bb",
			owner: process.pid,
			ownerStart: "this chopin",
			appId: "x",
			at: 1,
		}),
	);
	// One it can't remove, as one a process of a session Windows didn't end still holds a file in.
	let stuck = join(launches, "00000000000000cc", "held");
	mkdirSync(stuck, { recursive: true });
	writeFileSync(join(stuck, "file"), "x");
	chmodSync(stuck, 0o500);
	try {
		await sandboxFor(log, { base });
		expect(existsSync(gone)).toBe(false);
		expect(existsSync(live)).toBe(true);
		expect(existsSync(join(stuck, "file"))).toBe(true);
	} finally {
		chmodSync(stuck, 0o700);
	}
});

test("a chopin that starts keeps the folder of a launch whose record is being rewritten", async () => {
	let log: Log = [];
	let { base, directory, launches } = await sandboxFor(log);
	let live = join(launches, "00000000000000dd");
	mkdirSync(join(live, "tmp"), { recursive: true });
	// A sibling chopin is renaming the launch's record over itself, naming its account: for that
	// moment the record can't be read, but its file is there.
	mkdirSync(join(directory, "windows", "sessions"), { recursive: true });
	writeFileSync(join(directory, "windows", "sessions", "00000000000000dd.json"), '{"id":"00000');
	await sandboxFor(log, { base });
	expect(existsSync(live)).toBe(true);
});

test("chopin's folders are made with its access before anything in them is made, listed or removed", async () => {
	let log: Log = [];
	let { sandbox, launches, planners } = await sandboxFor(log);
	expect(log.slice(0, 2)).toEqual([
		`own ${launches} (may be there)`,
		`own ${planners} (may be there)`,
	]);
	await ran(sandbox, {
		kind: "build",
		command: ["node", "-e", "0"],
		cwd: "C:\\chopin-work",
		env: {},
		stdin: "ignore",
	});
	// A launch's own folder is made, never found; what it may change in it is lent folder by folder,
	// so it can never put a link where a folder the connector uses was. Of the folder itself it may
	// only see its attributes, as git and a program finding the real path of where it runs need.
	let folder = join(launches, "0000000000000001");
	expect(log).toContain(`own ${folder}`);
	expect(log.filter(line => line.startsWith(`lend ${folder} `))).toEqual([
		`lend ${folder} S-1-5-21-1-2-3-1001 see`,
	]);
	expect(log.indexOf(`lend ${folder} S-1-5-21-1-2-3-1001 see`)).toBeLessThan(
		log.indexOf("start A1-B1"),
	);
	for (let name of ["tmp", "homes", "work"]) {
		expect(log).toContain(`lend ${join(folder, name)} S-1-5-21-1-2-3-1001 change`);
	}
});

test("the host runs no git for a launch: its session's own makes its repository ready, from a read-only view of its source", async () => {
	let log: Log = [];
	let { sandbox, base, launches } = await sandboxFor(log);
	let checkout = join(base, "Users", "ada", "shop");
	let launch = plannerLaunch(base, checkout);
	await sandbox.makeDisk!(launch.disk!);
	await ran(sandbox, launch);
	let tree = readFileSync(launch.disk!, "utf8").trim();
	let folder = join(launches, "0000000000000001");
	let repository = win32.join(tree, "work", "shop");
	let at = (line: string) => log.indexOf(line);
	expect(at(`project ${join(checkout, ".git")}`)).toBeGreaterThan(-1);
	let prepared = at(`prepare ${repository} from ${join(folder, "source")}`);
	expect(prepared).toBeGreaterThan(at("start A1-B1"));
	expect(prepared).toBeLessThan(at(`exec A1-B1 in ${repository}`));
	expect(log[prepared - 1]).toMatch(/^run node\.exe .*prepare\.cjs$/);
});

test("a launch whose repository can't be made ready lets go of all it held, saying why", async () => {
	let log: Log = [];
	let { sandbox, base, launches } = await sandboxFor(log, {
		prepareFails: "fatal: repository not found",
	});
	let checkout = join(base, "shop");
	let launch = plannerLaunch(base, checkout);
	await sandbox.makeDisk!(launch.disk!);
	let spawned = sandbox.spawn(launch);
	let said = "";
	spawned.stderr.on("data", chunk => said += chunk);
	let code = await new Promise(resolve => spawned.once("close", resolve));
	expect(code).toBe(1);
	expect(said).toContain("fatal: repository not found");
	expect(log).toContain("deprovision A1-B1");
	expect(log).toContain(`unproject ${checkout}`);
	expect(existsSync(join(launches, "0000000000000001"))).toBe(false);
});

test("a launch stopped while its repository is being made ready is let go of at once", async () => {
	let log: Log = [];
	let { sandbox, base } = await sandboxFor(log, { prepareHangs: true });
	let launch = plannerLaunch(base, join(base, "shop"));
	await sandbox.makeDisk!(launch.disk!);
	let spawned = sandbox.spawn(launch);
	let closed = new Promise(resolve => spawned.once("close", resolve));
	while (!log.some(line => line.startsWith("prepare "))) {
		await new Promise(resolve => setTimeout(resolve, 5));
	}
	spawned.kill("SIGTERM");
	await closed;
	await new Promise(resolve => setTimeout(resolve, 20));
	expect(log).toContain("deprovision A1-B1");
});

test("a launch whose program Windows won't start lets go of all it held", async () => {
	let log: Log = [];
	let { sandbox } = await sandboxFor(log, {
		execThrows: "The system cannot find the file specified.",
	});
	let spawned = sandbox.spawn({
		kind: "build",
		command: ["node", "-e", "0"],
		cwd: "C:\\chopin-work",
		env: {},
		stdin: "ignore",
	});
	let said = "";
	spawned.stderr.on("data", chunk => said += chunk);
	let code = await new Promise(resolve => spawned.once("close", resolve));
	expect(code).toBe(1);
	expect(said).toContain("The system cannot find the file specified.");
	await new Promise(resolve => setTimeout(resolve, 20));
	expect(log).toContain("deprovision A1-B1");
});

test("a launch's program runs by the name its tools' PATH has, never the host's path to it", async () => {
	let log: Log = [];
	let { sandbox } = await sandboxFor(log);
	await ran(sandbox, {
		kind: "build",
		command: ["C:\\Users\\ada\\AppData\\Roaming\\npm\\atomic.cmd", "acp"],
		cwd: "C:\\chopin-work",
		env: {},
		stdin: "ignore",
	});
	expect(log).toContain("run atomic acp");
});

test("each program of a launch let in with a share joins the launch's job as it starts, by the launcher", async () => {
	let log: Log = [];
	let { sandbox, base } = await sandboxFor(log, { size: { processors: 2, memoryMib: 4096 } });
	let launch = plannerLaunch(base, join(base, "Users", "ada", "shop"));
	await sandbox.makeDisk!(launch.disk!);
	await ran(sandbox, launch);
	expect(log).toContain("attach A1-B1 at 4096 MiB 2 CPUs as planner");
	let inJob = `run ${LAUNCHER} launch Global\\chopin-launch-A1-B1 with`;
	// Its repository's preparing, and its program: never a program of its outside the job.
	expect(log.filter(line => line.startsWith("run "))).toEqual([
		expect.stringMatching(/^run .* with node\.exe .*prepare\.cjs$/),
		`${inJob} atomic acp`,
	]);
	expect(log.filter(line => line.startsWith("run ")).every(line => line.startsWith(inJob))).toBe(
		true,
	);
	// What it uses is in the pool's count from when its program starts.
	expect(log.indexOf("booted")).toBeGreaterThan(log.indexOf(`${inJob} atomic acp`));
});

test("a launch whose session Windows won't stop keeps its network, account and folder for the sweep", async () => {
	let log: Log = [];
	let unended: string[] = [];
	let { sandbox, base, launches } = await sandboxFor(log, {
		failStop: "Windows couldn't stop the agent's session: 0x8007054F",
		unended: (what, why) => unended.push(`${what}: ${why}`),
	});
	await ran(sandbox, plannerLaunch(base, join(base, "shop")));
	expect(unended).toEqual([
		"the Planner of Shop: Windows couldn't stop the agent's session: 0x8007054F",
	]);
	// Still running, so its network and denies stay until the sweep ends it.
	expect(log).not.toContain("detach A1-B1");
	expect(log).not.toContain("deprovision A1-B1");
	expect(existsSync(join(launches, "0000000000000001"))).toBe(true);
});

test("a launch whose session Windows won't end still lets go of the rest, and says so", async () => {
	let log: Log = [];
	let unended: string[] = [];
	let { sandbox, base, launches } = await sandboxFor(log, {
		fail: "Windows didn't end the session in 60 s",
		unended: (what, why) => unended.push(`${what}: ${why}`),
	});
	let checkout = join(base, "shop");
	await ran(sandbox, plannerLaunch(base, checkout));
	expect(unended).toEqual(["the Planner of Shop: Windows didn't end the session in 60 s"]);
	expect(log).toContain(`unproject ${checkout}`);
	expect(log).toContain("detach A1-B1");
	expect(log).not.toContain("deprovision A1-B1");
	// Its folder, which its session may still hold, waits for the sweep that ends the session.
	expect(existsSync(join(launches, "0000000000000001"))).toBe(true);
});

test("a launch whose session Windows won't end holds its room until a later try ends it", async () => {
	let log: Log = [];
	let ends: Parameters<typeof sandboxFor>[1] = {
		failStop: "Windows couldn't stop the agent's session: 0x8007054F",
		retryEndMs: 20,
		size: { processors: 2, memoryMib: 6144 },
	};
	let { sandbox, base, launches } = await sandboxFor(log, ends);
	await ran(sandbox, plannerLaunch(base, join(base, "shop")));
	// Its launch ended for Chopin, but it may still run: what it takes of the machine is held.
	await Bun.sleep(100);
	let at = (line: string) => log.indexOf(line);
	expect(at("share of the Planner of Shop ended")).toBeGreaterThan(-1);
	// Held before its share goes, so nothing waiting is let into it in between.
	expect(at("hold planner 6144 MiB")).toBeGreaterThan(-1);
	expect(at("hold planner 6144 MiB")).toBeLessThan(at("share of the Planner of Shop ended"));
	expect(log).not.toContain("release planner 6144 MiB");
	expect(log.filter(line => line === "stop A1-B1").length).toBeGreaterThan(1);
	// Once Windows ends it, its room, network, account and folder go.
	delete ends.failStop;
	await Bun.sleep(100);
	expect(at("deprovision A1-B1")).toBeGreaterThan(-1);
	expect(at("detach A1-B1")).toBeLessThan(at("deprovision A1-B1"));
	expect(at("release planner 6144 MiB")).toBeGreaterThan(at("deprovision A1-B1"));
	expect(log.filter(line => line === "release planner 6144 MiB")).toHaveLength(1);
	expect(log.filter(line => line === "share of the Planner of Shop ended")).toHaveLength(1);
	expect(existsSync(join(launches, "0000000000000001"))).toBe(false);
	// And it isn't tried again.
	let stops = log.filter(line => line === "stop A1-B1").length;
	await Bun.sleep(100);
	expect(log.filter(line => line === "stop A1-B1")).toHaveLength(stops);
});

test("a launch waiting for room isn't let into the room of a session Windows didn't end", async () => {
	const GIB = 1024 ** 3;
	// What the pool's agents use, as its cap measures it: the unended session's, while it runs.
	let used = 0;
	let pool = resourcePool({
		host: { processors: 8, memoryMib: 64 * 1024, multiVcpu: true },
		saved: { memoryMib: 8192, planner: { processors: 2, memoryMib: 6144 } },
		available: () => 60 * GIB,
		cap: { set() {}, used: () => used, cpu: false },
	});
	let log: Log = [];
	let ends: Parameters<typeof sandboxFor>[1] = {
		failStop: "Windows couldn't stop the agent's session: 0x8007054F",
		retryEndMs: 20,
		running: true,
		pool,
	};
	let { sandbox, base } = await sandboxFor(log, ends);
	let first = sandbox.spawn(plannerLaunch(base, join(base, "shop")));
	await new Promise(resolve => first.once("workload", resolve));
	used = 7.5 * GIB;
	// Another launch waits for room beside it.
	let second: string | undefined;
	void pool.admit({ kind: "build", what: "the build of Shop" }).then(admission => {
		second = "let in";
		admission.ended();
	});
	await Bun.sleep(20);
	expect(pool.waiting()).toBe(1);
	// The first is stopped, and Windows won't end its session, which still uses what it did.
	first.kill("SIGKILL");
	await Bun.sleep(50);
	expect(pool.held().planners).toBe(1);
	expect(second).toBeUndefined();
	// Once Windows ends it, its room goes, and the other is let in.
	delete ends.failStop;
	used = 0;
	await Bun.sleep(150);
	expect(pool.held().planners).toBe(0);
	expect(second).toBe("let in");
});

test("a launch whose program Windows won't start, and whose session it won't end, holds its room too", async () => {
	let log: Log = [];
	let ends: Parameters<typeof sandboxFor>[1] = {
		execThrows: "wxc-exec couldn't start",
		failStop: "Windows couldn't stop the agent's session: 0x8007054F",
		retryEndMs: 20,
	};
	let { sandbox } = await sandboxFor(log, ends);
	let spawned = sandbox.spawn({
		kind: "build",
		what: "the build of Shop",
		command: ["node", "-e", "0"],
		cwd: "C:\\chopin-work",
		env: {},
		stdin: "ignore",
	});
	await new Promise(resolve => spawned.once("close", resolve));
	await Bun.sleep(100);
	// Without a size of its own, at its kind's size the pool says.
	expect(log).toContain("hold build 4096 MiB");
	expect(log).not.toContain("release build 4096 MiB");
	delete ends.failStop;
	await Bun.sleep(100);
	expect(log).toContain("release build 4096 MiB");
});

test("a session a dead chopin left that the start's sweep can't end holds its room until a later sweep ends it", async () => {
	let log: Log = [];
	let { base, directory } = await sandboxFor(log);
	await Promise.all(sandboxes.splice(0).map(sandbox => sandbox.close()));
	// A Planner's session, recorded by a chopin that died.
	mkdirSync(join(directory, "windows", "sessions"), { recursive: true });
	writeFileSync(
		join(directory, "windows", "sessions", "00000000000000dd.json"),
		JSON.stringify({
			id: "00000000000000dd",
			owner: 2 ** 22 + 17,
			appId: appIdFor(directory),
			at: 1,
			kind: "planner",
			sandboxId: "iso:dd",
			agentUserName: "C3-C9",
			agentUserSid: "S-1-5-21-1-2-3-1047",
		}),
	);
	let deprovision = 1;
	let options: Parameters<typeof sandboxFor>[1] = {
		base,
		retryEndMs: 20,
		agentUsers: async () => [
			{ name: "C3-C9", sid: "S-1-5-21-1-2-3-1047", registrationId: appIdFor(directory) },
		],
		run: async args => ({
			code: args.includes("deprovision") ? deprovision : 0,
			stdout: "",
			stderr: "",
		}),
	};
	log.length = 0;
	await sandboxFor(log, options);
	// Held as the sandbox opens, before anything is let in.
	expect(log).toContain("hold planner 8192 MiB");
	await Bun.sleep(100);
	expect(log).not.toContain("release planner 8192 MiB");
	// Windows ends it at a later try.
	deprovision = 0;
	await Bun.sleep(100);
	expect(log).toContain("release planner 8192 MiB");
	expect(existsSync(join(directory, "windows", "sessions", "00000000000000dd.json"))).toBe(false);
});

test("every account may see the folders a launch's own in chopin's state are in, up to the first that isn't chopin's user's, before its session signs in", async () => {
	let log: Log = [];
	let { sandbox, base, directory } = await sandboxFor(log);
	// As a guest launch has them: its tokens and its agent's state, in its own folder in `guests`.
	let guest = join(directory, "guests", "planner-shop-0a1b2c3d4e5f");
	mkdirSync(guest, { recursive: true });
	let way = [guest, join(directory, "guests"), directory, base, dirname(base)].map(at =>
		`show ${at}`
	);
	let shown = () => log.filter(line => line.startsWith("show "));
	await ran(sandbox, {
		kind: "build",
		command: ["atomic", "acp"],
		cwd: "C:\\chopin-work",
		env: {},
		stdin: "ignore",
		own: [join(guest, "launch.tokens"), join(guest, "launch.agent")],
		agentHome: join(guest, "launch.agent"),
	});
	expect(shown()).toEqual([...way, ...way]);
	expect(log.lastIndexOf(way.at(-1)!)).toBeLessThan(log.indexOf("start A1-B1"));
	// A Planner's, given to its group, the same; its folder among the launches' is shown nothing.
	log.length = 0;
	let launch = { ...plannerLaunch(base, join(base, "shop")), own: [join(guest, "launch.tokens")] };
	await sandbox.makeDisk!(launch.disk!);
	await ran(sandbox, launch);
	expect(shown()).toEqual(way);
	expect(log.lastIndexOf(way.at(-1)!)).toBeLessThan(log.indexOf("start A2-B2"));
	// Folders of a launch's own anywhere else are left as they are.
	log.length = 0;
	await ran(sandbox, plannerLaunch(base, join(base, "shop")));
	expect(shown()).toEqual([]);
});

test("a launch whose own folders in chopin's state are in one that isn't chopin's user's own is refused, saying which", async () => {
	let log: Log = [];
	let base = mkdtempSync(join(tmpdir(), "chopin-windows-sandbox-"));
	let directory = join(base, "state");
	let guest = join(directory, "guests", "run-shop-0a1b2c3d4e5f");
	mkdirSync(guest, { recursive: true });
	let { sandbox } = await sandboxFor(log, { base, notOwn: new Set([join(directory, "guests")]) });
	let spawned = sandbox.spawn({
		kind: "build",
		command: ["atomic", "acp"],
		cwd: "C:\\chopin-work",
		env: {},
		stdin: "ignore",
		own: [join(guest, "launch.tokens")],
	});
	let said = "";
	spawned.stderr.on("data", chunk => said += chunk);
	let code = await new Promise(resolve => spawned.once("close", resolve));
	expect(code).toBe(1);
	expect(said).toContain(`${join(directory, "guests")}, in chopin's state, is a link or another's`);
	expect(log).not.toContain("start A1-B1");
});

test("a launch with no repository starts in a working directory that is there", async () => {
	let log: Log = [];
	let { sandbox, launches } = await sandboxFor(log);
	await ran(sandbox, {
		kind: "build",
		command: ["node", "-e", "0"],
		cwd: "C:\\chopin-work",
		env: {},
		stdin: "ignore",
	});
	expect(log).toContain(`exec A1-B1 in ${win32.join(launches, "0000000000000001", "work")}`);
});

test("an agent's start check runs in its launch's own work folder: chopin's empty folder it names is lent to no launch", async () => {
	let log: Log = [];
	let { sandbox, directory, launches } = await sandboxFor(log);
	// As the connect and install checks start an agent: in the state folder's `check` (`checkFolder`).
	let check = join(directory, "check");
	await ran(sandbox, {
		kind: "build",
		command: ["atomic-acp"],
		cwd: check,
		env: {},
		stdin: "pipe",
	});
	let work = join(launches, "0000000000000001", "work");
	expect(log).toContain(`exec A1-B1 in ${work}`);
	expect(log.filter(line => line.startsWith(`lend ${work} `))).toEqual([
		`lend ${work} S-1-5-21-1-2-3-1001 change`,
	]);
	expect(log.some(line => line.startsWith("lend ") && line.includes(check))).toBe(false);
});

test("a launch is refused before anything is made when its session couldn't open the folder it runs in", async () => {
	let log: Log = [];
	let { sandbox, base, directory } = await sandboxFor(log);
	let checkout = join(base, "Users", "ada", "shop");
	// A Planner's launch that would run in a folder of the connector's, which it neither has nor reads.
	let launch = { ...plannerLaunch(base, checkout), cwd: join(directory, "check") };
	let made = log.length;
	expect(() => sandbox.spawn(launch)).toThrow(
		`Not run: ${
			join(directory, "check")
		} is no folder its session may open. A launch runs in its work folder, a folder of the person's it reads, or one of its own.`,
	);
	expect(log.slice(made)).toEqual([]);
});

test("a launch runs where its account may open the folder: its work folder, a folder it reads or its own, as its session has each", () => {
	let launch = (cwd: string, more: Partial<Launch> = {}): Launch => ({
		kind: "build",
		command: ["node"],
		cwd,
		env: {},
		stdin: "ignore",
		...more,
	});
	let repository = { source: "C:\\Users\\ada\\shop\\.git", path: "C:\\chopin-work\\shop" };
	expect(runsIn(launch("C:\\chopin-work"))).toBe("moved");
	expect(runsIn(launch("c:\\CHOPIN-WORK\\shop", { repository }))).toBe("moved");
	expect(
		runsIn(launch("C:\\Users\\ada\\shop\\docs", { reads: ["C:\\Users\\ada\\shop"], repository })),
	)
		.toBe("moved");
	expect(
		runsIn(
			launch("C:\\state\\guests\\1\\agent", {
				agentHome: "C:\\state\\guests\\1\\agent",
				repository,
			}),
		),
	)
		.toBe("lent");
	expect(
		runsIn(
			launch("C:\\state\\guests\\1\\launch.tokens", {
				own: ["C:\\state\\guests\\1\\launch.tokens"],
				disk: "C:\\state\\a.disk",
			}),
		),
	)
		.toBe("lent");
	// No repository and no disk: its own work folder, in place of a folder it has no way into.
	expect(runsIn(launch("C:\\state\\check"))).toBe("work");
	// A folder whose name only starts the same, or holds the one it has, is none of its own.
	expect(runsIn(launch("C:\\chopin-workshop", { repository }))).toBeUndefined();
	expect(runsIn(launch("C:\\Users\\ada", { reads: ["C:\\Users\\ada\\shop"], repository })))
		.toBeUndefined();
	expect(runsIn(launch("C:\\state\\check", { disk: "C:\\state\\a.disk" }))).toBeUndefined();
});

test("a sandbox names what it staged, its MXC and its tools by key, for --prepare to record", async () => {
	let mxc = { version: "1.1.0", sha256: "0".repeat(64) };
	let { sandbox } = await sandboxFor([], { mxc });
	expect(sandbox.staged).toEqual({ mxc, tools: ["k"] });
});

test("each launch's temporary files go to a folder of its own, lent to its account alone, never one every account shares", async () => {
	let log: Log = [];
	let environments: Record<string, string | undefined>[] = [];
	let { sandbox, launches } = await sandboxFor(log, { environments });
	let launch: Launch = {
		kind: "build",
		command: ["node", "-e", "0"],
		cwd: "C:\\chopin-work",
		env: { TEMP: "C:\\Windows\\Temp", TMP: "C:\\Users\\Public" },
		stdin: "ignore",
	};
	await ran(sandbox, launch);
	await ran(sandbox, launch);
	let first = join(launches, "0000000000000001", "tmp");
	let second = join(launches, "0000000000000002", "tmp");
	expect(environments.map(env => [env.TEMP, env.TMP])).toEqual([[first, first], [second, second]]);
	expect(
		log.filter(line => line.startsWith(`lend ${first} `) || line.startsWith(`lend ${second} `)),
	).toEqual([
		`lend ${first} S-1-5-21-1-2-3-1001 change`,
		`lend ${second} S-1-5-21-1-2-3-1002 change`,
	]);
	expect([existsSync(first), existsSync(second)]).toEqual([false, false]);
});

test("a launch the helper found must end is ended, saying why on its stderr", async () => {
	let log: Log = [];
	let ended: Ended = new Map();
	let { sandbox } = await sandboxFor(log, { running: true, ended });
	let spawned = sandbox.spawn({
		kind: "build",
		command: ["node", "-e", "0"],
		cwd: "C:\\chopin-work",
		env: {},
		stdin: "ignore",
	});
	let said = "";
	spawned.stderr.on("data", chunk => said += chunk);
	let closed = new Promise<void>(resolve => spawned.once("close", () => resolve()));
	await new Promise(resolve => spawned.once("workload", resolve));
	ended.set("A1-B1", {
		reason: "The machine's DNS service restarted while this launch was starting a lookup.",
		outOfMemory: false,
	});
	await closed;
	expect(said).toContain(
		"The machine's DNS service restarted while this launch was starting a lookup.",
	);
	expect(log).toContain("deprovision A1-B1");
}, 10_000);

test("a launch's kind goes with its share, and a helper that refuses it is asked again without and never told one again", async () => {
	let log: Log = [];
	let { sandbox, base } = await sandboxFor(log, {
		size: { processors: 2, memoryMib: 4096 },
		oldHelper: true,
	});
	let launch = plannerLaunch(base, join(base, "Users", "ada", "shop"));
	await sandbox.makeDisk!(launch.disk!);
	await ran(sandbox, launch);
	await ran(sandbox, launch);
	expect(log.filter(line => /^(attach|refuse) /.test(line))).toEqual([
		"refuse A1-B1's kind",
		"attach A1-B1 at 4096 MiB 2 CPUs",
		"attach A2-B2 at 4096 MiB 2 CPUs",
	]);
});

/** Waits for `line` in `log`, failing if it isn't there within `ms`. */
async function logged(log: Log, line: string, ms: number) {
	let deadline = Date.now() + ms;
	while (!log.includes(line)) {
		if (Date.now() > deadline) {
			throw new Error(`"${line}" wasn't logged within ${ms} ms: ${log.join("; ")}`);
		}
		await Bun.sleep(5);
	}
}

describe("a build the helper ended because its pool's memory was full", () => {
	let build = {
		kind: "build" as const,
		command: ["node", "-e", "0"],
		cwd: "C:\\chopin-work",
		env: {},
		stdin: "ignore" as const,
	};
	let memory = {
		reason:
			"Stopped for memory: this runner's memory was full, and its Planner keeps priority on it, so chopin ended this build.",
		outOfMemory: true,
	};

	test(
		"says so as it exits, as its machine ending it for memory, never in the helper's words on its stderr",
		async () => {
			let log: Log = [];
			let ended: Ended = new Map();
			let { sandbox } = await sandboxFor(log, { running: true, ended });
			let spawned = sandbox.spawn(build);
			let said = "";
			spawned.stderr.on("data", chunk => said += chunk);
			let heard: string[] = [];
			spawned.once(
				"out-of-memory",
				(error: Error) => heard.push(`out of memory: ${error instanceof OutOfMemory}`),
			);
			spawned.once("exit", () => heard.push("exit"));
			let closed = new Promise<void>(resolve => spawned.once("close", () => resolve()));
			await new Promise(resolve => spawned.once("workload", resolve));
			ended.set("A1-B1", memory);
			await closed;
			expect(heard).toEqual(["out of memory: true", "exit"]);
			expect(said).not.toContain("Stopped for memory");
			expect(log).toContain("deprovision A1-B1");
		},
		10_000,
	);

	test("says so when its session ends before chopin next asks the helper, which it asks as it exits", async () => {
		let log: Log = [];
		let ended: Ended = new Map();
		let { sandbox } = await sandboxFor(log, { ended });
		ended.set("A1-B1", memory);
		let spawned = sandbox.spawn(build);
		let heard: string[] = [];
		spawned.once("out-of-memory", () => heard.push("out of memory"));
		spawned.once("exit", () => heard.push("exit"));
		await new Promise<void>(resolve => spawned.once("close", () => resolve()));
		expect(heard).toEqual(["out of memory", "exit"]);
		// Asked before its session is let go of, while the helper still holds its record.
		expect(log.indexOf("asked what ended")).toBeLessThan(log.indexOf("detach A1-B1"));
	});

	test("says so when its session is let go of while the helper is still being asked, which it is first", async () => {
		let log: Log = [];
		let ended: Ended = new Map([["A1-B1", memory]]);
		let answer!: () => void;
		let answered = new Promise<void>(resolve => answer = resolve);
		let { sandbox } = await sandboxFor(log, { ended, answering: () => answered });
		let spawned = sandbox.spawn(build);
		let heard: string[] = [];
		spawned.once("out-of-memory", () => heard.push("out of memory"));
		spawned.once("exit", () => heard.push("exit"));
		let closed = new Promise<void>(resolve => spawned.once("close", () => resolve()));
		await logged(log, "asked what ended", 2_000);
		// Its run lets go of it at once, as one that read its agent's end does.
		spawned.kill("SIGKILL");
		await Bun.sleep(50);
		expect(log).not.toContain("detach A1-B1");
		answer();
		await closed;
		expect(heard).toEqual(["out of memory", "exit"]);
		expect(log.indexOf("answered what ended")).toBeLessThan(log.indexOf("detach A1-B1"));
		expect(log.filter(line => line === "asked what ended")).toHaveLength(1);
	});

	test(
		"a launch let go of is stopped at once, however long the helper takes to say how it ended",
		async () => {
			let log: Log = [];
			let { sandbox } = await sandboxFor(log, {
				running: true,
				// A helper that never answers.
				answering: () => new Promise(() => {}),
			});
			let spawned = sandbox.spawn(build);
			let closed = new Promise<void>(resolve => spawned.once("close", () => resolve()));
			await new Promise(resolve => spawned.once("workload", resolve));
			let started = Date.now();
			spawned.kill("SIGKILL");
			// Its session's stop begins within a second.
			await logged(log, "stop A1-B1", 1_000);
			// Its record goes once the helper had its chance to say, within the bound.
			await closed;
			expect(Date.now() - started).toBeLessThan(ENDED_ASK_MS + 2_000);
			expect(log.indexOf("stop A1-B1")).toBeLessThan(log.indexOf("detach A1-B1"));
		},
		10_000,
	);

	test("a launch that ended otherwise exits as before", async () => {
		let log: Log = [];
		let { sandbox } = await sandboxFor(log);
		let spawned = sandbox.spawn(build);
		let heard: string[] = [];
		spawned.once("out-of-memory", () => heard.push("out of memory"));
		spawned.once("exit", () => heard.push("exit"));
		await new Promise<void>(resolve => spawned.once("close", () => resolve()));
		expect(heard).toEqual(["exit"]);
	});
});

describe("session detach completes before launch stop and sandbox close return", () => {
	let build: Launch = {
		kind: "build",
		what: "the build 1",
		command: ["atomic-acp"],
		cwd: "C:\\chopin-work\\shop",
		env: {},
		stdin: "ignore",
	};

	test("sandbox.close waits for an exited launch's in-flight detach and deprovision, and refuses later spawns", async () => {
		let log: Log = [];
		let finishDetach = Promise.withResolvers<void>();
		let { sandbox } = await sandboxFor(log, { detaching: () => finishDetach.promise });
		let spawned = sandbox.spawn(build);
		await new Promise<void>(resolve => spawned.once("exit", () => resolve()));
		await logged(log, "detach-start A1-B1", 2_000);

		let closed = false;
		let closing = sandbox.close().then(() => {
			closed = true;
		});
		await Bun.sleep(40);
		expect(closed).toBe(false);
		expect(() => sandbox.spawn(build)).toThrow();

		finishDetach.resolve();
		await closing;
		expect(closed).toBe(true);
		expect(log).toContain("detach A1-B1");
		expect(log).toContain("deprovision A1-B1");
		expect(log.filter(line => line === "detach A1-B1")).toHaveLength(1);
	});

	test("sandbox.close stops and detaches a still-running launch before returning", async () => {
		let log: Log = [];
		let finishDetach = Promise.withResolvers<void>();
		let { sandbox } = await sandboxFor(log, {
			running: true,
			detaching: () => finishDetach.promise,
		});
		let spawned = sandbox.spawn(build);
		await new Promise(resolve => spawned.once("workload", resolve));

		let closed = false;
		let closing = sandbox.close().then(() => {
			closed = true;
		});
		await logged(log, "detach-start A1-B1", 2_000);
		expect(closed).toBe(false);

		finishDetach.resolve();
		await closing;
		expect(closed).toBe(true);
		expect(log).toContain("stop A1-B1");
		expect(log).toContain("detach A1-B1");
		expect(log).toContain("deprovision A1-B1");
		expect(log.filter(line => line === "detach A1-B1")).toHaveLength(1);
	});

	test("stopSession awaits detach after a self-exit and is idempotent with sandbox.close", async () => {
		let log: Log = [];
		let finishDetach = Promise.withResolvers<void>();
		let { sandbox } = await sandboxFor(log, { detaching: () => finishDetach.promise });
		let spawned = sandbox.spawn(build);
		await new Promise<void>(resolve => spawned.once("exit", () => resolve()));
		await logged(log, "detach-start A1-B1", 2_000);

		expect(typeof spawned.stopSession).toBe("function");
		let stopped = false;
		let stopping = spawned.stopSession!(0).then(() => {
			stopped = true;
		});
		let closing = sandbox.close();
		await Bun.sleep(40);
		expect(stopped).toBe(false);

		finishDetach.resolve();
		await Promise.all([stopping, closing]);
		expect(stopped).toBe(true);
		expect(log).toContain("deprovision A1-B1");
		expect(log.filter(line => line === "detach A1-B1")).toHaveLength(1);
	});

	test("stopSession while a launch is preparing waits for its session to detach and deprovision", async () => {
		let log: Log = [];
		let finishDetach = Promise.withResolvers<void>();
		let { sandbox, base } = await sandboxFor(log, {
			prepareHangs: true,
			detaching: () => finishDetach.promise,
		});
		let source = join(base, "repo.git");
		mkdirSync(source, { recursive: true });
		let spawned = sandbox.spawn({
			...build,
			repository: { source, path: "C:\\chopin-work\\shop" },
		});
		let deadline = Date.now() + 2_000;
		while (!log.some(line => line.startsWith("prepare "))) {
			if (Date.now() > deadline) throw new Error(`prepare wasn't logged: ${log.join("; ")}`);
			await Bun.sleep(5);
		}

		let stopped = false;
		let stopping = spawned.stopSession!(0).then(() => {
			stopped = true;
		});
		await logged(log, "detach-start A1-B1", 2_000);
		expect(stopped).toBe(false);

		finishDetach.resolve();
		await stopping;
		expect(stopped).toBe(true);
		expect(log).toContain("detach A1-B1");
		expect(log).toContain("deprovision A1-B1");
		expect(log.filter(line => line === "detach A1-B1")).toHaveLength(1);
	});

	test("sandbox.close during helper.attach on a repository launch never starts prepare.cjs and drains detach", async () => {
		let log: Log = [];
		let finishAttach = Promise.withResolvers<void>();
		let attachEntered = Promise.withResolvers<void>();
		let finishDetach = Promise.withResolvers<void>();
		let { sandbox, base } = await sandboxFor(log, {
			detaching: () => finishDetach.promise,
			onAttach: async () => {
				attachEntered.resolve();
				await finishAttach.promise;
			},
		});
		let source = join(base, "repo.git");
		mkdirSync(source, { recursive: true });
		let spawned = sandbox.spawn({
			...build,
			repository: { source, path: "C:\\chopin-work\\shop" },
		});
		let exited = new Promise<void>(resolve => spawned.once("close", () => resolve()));
		await attachEntered.promise;

		let closed = false;
		let closing = sandbox.close().then(() => {
			closed = true;
		});
		finishAttach.resolve();
		await logged(log, "detach-start A1-B1", 2_000);
		expect(closed).toBe(false);
		expect(log.some(line => line.startsWith("prepare "))).toBe(false);
		expect(log.some(line => line.startsWith("exec A1-B1 "))).toBe(false);

		finishDetach.resolve();
		await Promise.all([exited, closing]);
		expect(closed).toBe(true);
		expect(log.some(line => line.startsWith("prepare "))).toBe(false);
		expect(log.some(line => line.startsWith("exec A1-B1 "))).toBe(false);
		expect(log).toContain("detach A1-B1");
		expect(log).toContain("deprovision A1-B1");
	});

	test("sandbox.close racing at the prepare-to-start handoff hits starter.start fence, spawns no guest, and drains release", async () => {
		let log: Log = [];
		let finishDetach = Promise.withResolvers<void>();
		let closing: Promise<void> | undefined;
		let closed = false;
		let sandboxRef: Sandbox | undefined;
		let { sandbox } = await sandboxFor(log, {
			detaching: () => finishDetach.promise,
			onAttach: () => {
				// Let helper.attach -> .catch -> prepare() -> prep's launchSignal.throwIfAborted()
				// finish first, then trigger close() right before awaitingStart calls starter.start().
				void Promise.resolve()
					.then(() => {})
					.then(() => {})
					.then(() => {})
					.then(() => {
						closing = sandboxRef!.close().then(() => {
							closed = true;
						});
					});
			},
		});
		sandboxRef = sandbox;
		try {
			let spawned = sandbox.spawn(build);
			let said = "";
			spawned.stderr.on("data", chunk => said += String(chunk));
			let exited = new Promise<void>(resolve => spawned.once("close", () => resolve()));
			await logged(log, "detach-start A1-B1", 2_000);
			expect(closed).toBe(false);
			expect(log.some(line => line.startsWith("exec A1-B1 "))).toBe(false);

			finishDetach.resolve();
			await Promise.all([exited, closing!]);
			expect(closed).toBe(true);
			// Proves starter.start()'s own synchronous closing fence fired (not prep's launchSignal.throwIfAborted()).
			expect(said).toContain("Not run: the Windows sandbox is closing.");
			expect(log.some(line => line.startsWith("exec A1-B1 "))).toBe(false);
			expect(log).toContain("detach A1-B1");
			expect(log).toContain("deprovision A1-B1");
		} finally {
			finishDetach.resolve();
		}
	});

	test("sandbox.close awaits an in-flight retry pass and terminates cleanly if session stop persistently fails", async () => {
		// Case 1: first end fails (parks in holding), retry begins and blocks in detach, close awaits retry.
		let log1: Log = [];
		let unended1: Array<[string, string]> = [];
		let finishRetryDetach = Promise.withResolvers<void>();
		let { sandbox: sandbox1 } = await sandboxFor(log1, {
			failStopCount: { left: 1, message: "transient stop failure" },
			retryEndMs: 20,
			detaching: () => finishRetryDetach.promise,
			unended: (what, why) => unended1.push([what, why]),
		});
		let spawned1 = sandbox1.spawn(build);
		await new Promise<void>(resolve => spawned1.once("exit", () => resolve()));
		await logged(log1, "detach-start A1-B1", 2_000);
		expect(unended1).toEqual([["the build 1", "transient stop failure"]]);

		let closed1 = false;
		let closing1 = sandbox1.close().then(() => {
			closed1 = true;
		});
		await Bun.sleep(40);
		expect(closed1).toBe(false);

		finishRetryDetach.resolve();
		await closing1;
		expect(closed1).toBe(true);
		expect(log1).toContain("detach A1-B1");
		expect(log1).toContain("deprovision A1-B1");

		// Case 2: persistent failure does not hang close(); unended is reported and record stays un-deprovisioned.
		let log2: Log = [];
		let unended2: Array<[string, string]> = [];
		let { sandbox: sandbox2 } = await sandboxFor(log2, {
			failStop: "persistent stop failure",
			unended: (what, why) => unended2.push([what, why]),
		});
		let spawned2 = sandbox2.spawn(build);
		await new Promise<void>(resolve => spawned2.once("exit", () => resolve()));
		await sandbox2.close();
		expect(unended2).toEqual([["the build 1", "persistent stop failure"]]);
		expect(log2).not.toContain("detach A1-B1");
		expect(log2).not.toContain("deprovision A1-B1");
	});

	test("a started Windows launch exposes relocate() mapping WINDOWS_WORK to its concrete work folder", async () => {
		let log: Log = [];
		let { sandbox, launches } = await sandboxFor(log, { running: true });
		let spawned = sandbox.spawn(build);
		await new Promise(resolve => spawned.once("workload", resolve));
		expect(typeof spawned.relocate).toBe("function");
		let expectedWork = join(launches, "0000000000000001", "work");
		expect(spawned.relocate!("C:\\chopin-work/Hello-World")).toBe(
			`${expectedWork.replaceAll("/", "\\")}\\Hello-World`,
		);
		expect(spawned.relocate!("C:\\chopin-work")).toBe(expectedWork.replaceAll("/", "\\"));
		await sandbox.close();
	});

	test("a Windows launch expands {image} in command arguments to its tools root, never in the program or escaping the root", async () => {
		let log: Log = [];
		let imageRoot = "C:\\ProgramData\\chopin-939bbdde\\tools\\ready\\fd6605285ed2c1a0";
		let { sandbox, launches } = await sandboxFor(log, { toolsRoot: imageRoot });
		await ran(sandbox, {
			kind: "build",
			command: [
				"{image}\\atomic-acp.cmd",
				"--",
				"-e",
				"{image}\\node_modules\\@scope\\pkg",
				"{image}/plugins/. cache/extension.mjs",
				"{image}\\. hidden\\file",
				"--ext={image}/extra/ext.mjs",
				"NAME={image}/plugins/. cache/extension.mjs",
				"{image}",
				"C:\\chopin-work\\{image}",
				"{image}/a.js https://example.com",
				"label@host={image}/file",
				"{images}\\untouched",
				"foo\\{image}",
				"{image}\\..\\escape",
			],
			cwd: "C:\\chopin-work",
			env: {},
			stdin: "ignore",
		});
		let expectedWork = win32.join(join(launches, "0000000000000001", "work"), "{image}");
		expect(log).toContain(
			[
				"run",
				"atomic-acp",
				"--",
				"-e",
				`${imageRoot}\\node_modules\\@scope\\pkg`,
				`${imageRoot}\\plugins\\. cache\\extension.mjs`,
				`${imageRoot}\\. hidden\\file`,
				`--ext=${imageRoot}\\extra\\ext.mjs`,
				`NAME=${imageRoot}\\plugins\\. cache\\extension.mjs`,
				imageRoot,
				expectedWork,
				"{image}/a.js https://example.com",
				"label@host={image}/file",
				"{images}\\untouched",
				"foo\\{image}",
				"{image}\\..\\escape",
			].join(" "),
		);
	});
});
