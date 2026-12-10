import { expect, jest, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type BaseCheckpoint, runBaseBuild } from "./base-build";
import { engineCheckpoint } from "./base-engine";
import { poolBaseBuilder } from "./base-builder";
import { engineReadsKeyFiles, HOST_FACTS } from "./snapshot-engine";
import {
	GUEST_CLONE,
	guestBaseRuntime,
	type GuestBaseSteps,
	guestEnv,
	GuestStepUnconfirmed,
	revokeUntilEnded,
	runGuestBase,
	runInGuest,
} from "./guest-base-build";
import { revokeGitHubToken } from "./github-token";
import { GuestChannelError } from "./guest-channel";
import { ConnectorError } from "./mcp";
import { createOutput } from "./output";
import { GUEST_NO_PROXY } from "./launch-spec";
import { redirectedRevocation, withGitHubApi } from "./testing/github-api";
import { type GuestLaunches, type GuestOutput, VmRefused, type VmSession } from "./vm-session";

const LEASE = "11111111-2222-4333-8444-555555555555";
const BASE = "66666666-7777-4888-8999-aaaaaaaaaaaa";
const COMMIT = "7fd1a60b01f91b314f59955a4e4d4e80d8edf11d";
const TOKEN = "ghs_guestBaseCloneToken0123456789";
const SHA = "a".repeat(64);
const ATTACHMENT = "0123456789abcdef0123456789abcdef";
const id = (step: string) => `base-${LEASE}-${step}`;

type Step = { code: number | null; stdout?: string; forget?: "fails"; exit?: "never" };

/** A guest launcher that runs nothing: each launch ends as `steps` says, and every call is logged. */
function launcher(log: string[], steps: Record<string, Step> = {}) {
	let started = new Map<string, { argv: string[]; env: Record<string, string>; cwd: string }>();
	let put = new Map<string, string>();
	let attached = new Map<string, GuestOutput>();
	let fake: GuestLaunches = {
		async start(launch, process) {
			log.push(`start ${launch}`);
			started.set(launch, process);
		},
		async attach(launch, _from, handlers: GuestOutput) {
			log.push(`attach ${launch}`);
			attached.set(launch, handlers);
			let step = steps[launch.slice(id("").length)] ?? { code: 0 };
			if (step.exit === "never") return;
			queueMicrotask(() => {
				if (step.stdout) handlers.output("stdout", Buffer.from(step.stdout), 0);
				handlers.exit({ code: step.code, signal: null });
			});
		},
		async signal(launch, signal) {
			log.push(`signal ${launch} ${signal}`);
			queueMicrotask(() => attached.get(launch)?.exit({ code: null, signal }));
		},
		async put(launch, name, data) {
			log.push(`put ${launch} ${name}`);
			put.set(`${launch}/${name}`, Buffer.from(data).toString("utf8"));
		},
		async forget(launch) {
			log.push(`forget ${launch}`);
			if (steps[launch.slice(id("").length)]?.forget === "fails") {
				throw new Error("The launcher couldn't remove the launch's folder.");
			}
		},
	};
	return { fake, started, put };
}

/** The secret of a guest machine's own proxy, which a save of its base must never hold. */
const PROXY_SECRET = "proxy-secret-0123456789";

/** A running guest machine; its first `stopFailures` stops aren't confirmed. */
function session(log: string[], launches: GuestLaunches, stopFailures = 0): VmSession {
	let stops = 0;
	return {
		slot: 0,
		proxy: `http://chopin:${PROXY_SECRET}@172.29.0.1:3128`,
		secrets: [PROXY_SECRET],
		launcher: launches,
		credentialFile: (launch, name) => `/run/chopin/launches/${launch}/${name}`,
		async connectLauncher() {
			throw new Error("A base build uses the session's own launcher.");
		},
		tools: { node: "/opt/chopin/node/bin/node", atomic: "/opt/chopin/atomic/index.js" },
		async stop() {
			log.push("stop");
			if (++stops <= stopFailures) throw new VmRefused("busy", "The helper is busy.");
		},
	};
}

/** A guest base build's steps against stand-ins, logging every host step in `log`. */
function steps(
	log: string[],
	options: {
		launches?: GuestLaunches;
		disk?: string;
		attachment?: unknown;
		createDisk?: "refused";
		startVm?: "refused" | "unconfirmed";
		cleanupFailures?: number;
		stopFailures?: number;
		cloneLeft?: number;
		revoke?: "refused" | "github";
	} = {},
) {
	let launches = options.launches ?? launcher(log).fake;
	let positions = 0;
	let secrets: Array<readonly string[]> = [];
	let helperRequests: Array<Record<string, unknown>> = [];
	let built: GuestBaseSteps = {
		job: {
			leaseId: LEASE,
			baseId: BASE,
			lease: { signed: "lease" },
			repository: "octocat/Hello-World",
			commit: COMMIT,
			clone: { token: TOKEN, deadline: performance.now() + (options.cloneLeft ?? 60_000) },
		},
		guests: {
			cpus: 4,
			memoryMiB: 8192,
			async startVm(helper, request) {
				log.push(`startVm ${helper} ${JSON.stringify(request)}`);
				if (options.startVm === "refused") throw new Error("The helper refused start-vm.");
				if (options.startVm === "unconfirmed") {
					let tries = 0;
					throw new VmRefused(
						"cleanup-unconfirmed",
						"The machine the start may have started isn't confirmed down.",
						async () => {
							log.push("cleanup");
							// The first tries still can't confirm it.
							if (++tries <= (options.cleanupFailures ?? 1)) {
								throw new VmRefused("busy", "The helper is busy.");
							}
						},
					);
				}
				return session(log, launches, options.stopFailures);
			},
		},
		helper: "/run/pool/helper.sock",
		async revokeToken(token, signal) {
			log.push(`revoke ${token === TOKEN ? "clone token" : "another token"}`);
			if (options.revoke === "refused") throw new Error("GitHub answered 503 to revoking a token.");
			if (options.revoke === "github") await revokeGitHubToken(token, signal);
		},
		async askHelper(request) {
			helperRequests.push(request);
			log.push(`helper ${request.op}`);
			if (request.op === "create-disk") {
				if (options.createDisk === "refused") {
					throw new ConnectorError(
						"pool-image-helper",
						"The pool image helper refused create-disk (attached). Check the helper's service logs.",
					);
				}
				let reply: Record<string, unknown> = { imageId: options.disk ?? BASE };
				let token = "attachment" in options ? options.attachment : ATTACHMENT;
				if (token !== undefined) reply.attachment = token;
				return reply;
			}
			return {};
		},
		async checkpoint(_signal, listed): Promise<BaseCheckpoint> {
			let position = ++positions as 1 | 2;
			secrets.push(listed);
			log.push(`checkpoint ${position}`);
			return {
				attestation: { position },
				position,
				async upload() {
					log.push(`upload ${position}`);
					return { contentId: `base-${"b".repeat(32)}`, rawSha256: SHA, compactSha256: SHA };
				},
				async release() {
					log.push(`release ${position}`);
				},
			};
		},
		scratch: {
			async make() {
				log.push("scratch made");
			},
			async remove() {
				log.push("scratch removed");
			},
		},
		async report(report) {
			log.push(`report ${JSON.stringify(report)}`);
		},
		kept() {
			log.push("kept");
		},
	};
	return { built, secrets, helperRequests };
}

const build = (runtime: GuestBaseSteps) =>
	runBaseBuild({
		leaseId: LEASE,
		deadline: performance.now() + 60 * 60_000,
		signal: new AbortController().signal,
		runtime: guestBaseRuntime(runtime),
	});

const SETUP_OK = { code: 0, stdout: '{"ok":true}\n' };

test("the clone's token is put only for the clone step, which is forgotten before checkout and setup start", async () => {
	let log: string[] = [];
	let guest = launcher(log, { setup: SETUP_OK });
	let { built } = steps(log, { launches: guest.fake });

	expect(await build(built)).toBe("reported");

	let at = (entry: string) => log.indexOf(entry);
	for (let step of ["clone", "checkout", "setup"]) expect(log).toContain(`forget ${id(step)}`);
	expect(log.filter(entry => entry.startsWith("put "))).toEqual([`put ${id("clone")} github`]);
	expect(guest.put.get(`${id("clone")}/github`)).toBe(`${TOKEN}\n`);
	expect(at(`put ${id("clone")} github`)).toBeLessThan(at(`start ${id("clone")}`));
	expect(at(`forget ${id("clone")}`)).toBeLessThan(at(`start ${id("checkout")}`));
	expect(at(`forget ${id("clone")}`)).toBeLessThan(at(`start ${id("setup")}`));
	let clone = guest.started.get(id("clone"))!;
	expect(clone.env.CHOPIN_GITHUB_TOKEN_FILE).toBe(`/run/chopin/launches/${id("clone")}/github`);
	expect(clone.argv.slice(4)).toEqual([
		"https://github.com/octocat/Hello-World.git",
		"/work/Hello-World",
		COMMIT,
	]);
	expect(JSON.stringify([...guest.started.values()])).not.toContain(TOKEN);
	expect(guest.started.get(id("checkout"))!.env.CHOPIN_GITHUB_TOKEN_FILE).toBeUndefined();
	expect(guest.started.get(id("setup"))!.env.CHOPIN_GITHUB_TOKEN_FILE).toBeUndefined();
});

test("the clone's token is revoked at GitHub once the clone step is over, before the repository's code runs", async () => {
	let log: string[] = [];
	let { built } = steps(log, { launches: launcher(log, { setup: SETUP_OK }).fake });

	expect(await build(built)).toBe("reported");

	let at = (entry: string) => log.indexOf(entry);
	expect(log.filter(entry => entry.startsWith("revoke "))).toEqual(["revoke clone token"]);
	expect(at(`forget ${id("clone")}`)).toBeLessThan(at("revoke clone token"));
	expect(at("revoke clone token")).toBeLessThan(at(`start ${id("checkout")}`));
	expect(at("revoke clone token")).toBeLessThan(at(`start ${id("setup")}`));
});

test("a token GitHub doesn't confirm ended fails the build before the repository's code runs", async () => {
	let log: string[] = [];
	let { built } = steps(log, {
		launches: launcher(log, { setup: SETUP_OK }).fake,
		revoke: "refused",
	});

	expect(await build(built)).toBe("failed");

	expect(log.some(entry => entry.startsWith(`start ${id("checkout")}`))).toBe(false);
	expect(log.some(entry => entry.startsWith(`start ${id("setup")}`))).toBe(false);
	expect(log).toContain("stop");
	expect(log.at(-1)).toBe(`report ${JSON.stringify({ lease: LEASE, failed: true })}`);
});

test("a revocation GitHub answers through a redirect fails the build before the repository's code runs", async () => {
	let log: string[] = [];
	let asked: string[] = [];
	let { built } = steps(log, {
		launches: launcher(log, { setup: SETUP_OK }).fake,
		revoke: "github",
	});

	await withGitHubApi(redirectedRevocation(asked), async () => {
		expect(await build(built)).toBe("failed");
	});

	expect(asked).toEqual(["DELETE /installation/token"]);
	expect(log.some(entry => entry.startsWith(`start ${id("checkout")}`))).toBe(false);
	expect(log.some(entry => entry.startsWith(`start ${id("setup")}`))).toBe(false);
	expect(log).toContain("stop");
});

test("a setup that prints more than its result where the result goes fails the build", async () => {
	let log: string[] = [];
	let noisy = { code: 0, stdout: `${"installing...\n".repeat(400)}{"ok":true}\n` };
	let { built } = steps(log, { launches: launcher(log, { setup: noisy }).fake });

	expect(await build(built)).toBe("failed");

	expect(log).not.toContain(`start ${id("trim")}`);
	expect(log.some(entry => entry.startsWith("upload"))).toBe(false);
	expect(log.indexOf("stop")).toBeLessThan(log.indexOf("helper detach"));
});

test("a setup that succeeds trims, flushes and stops the guest before the prepared base is cloned", async () => {
	let log: string[] = [];
	let guest = launcher(log, { setup: SETUP_OK });
	let { built, secrets } = steps(log, { launches: guest.fake });

	expect(await build(built)).toBe("reported");

	let at = (entry: string) => log.indexOf(entry);
	expect(guest.started.get(id("trim"))!.argv).toEqual(["sh", "-c", "fstrim -a >&2 || true; sync"]);
	expect(at(`forget ${id("setup")}`)).toBeLessThan(at(`start ${id("trim")}`));
	expect(at(`forget ${id("trim")}`)).toBeLessThan(at("stop"));
	expect(at("stop")).toBeLessThan(at("checkpoint 2"));
	expect(at("upload 2")).toBeGreaterThan(at("checkpoint 2"));
	// Neither the clone's token nor the proxy's secret is saved with the base.
	expect(secrets).toEqual([[TOKEN, PROXY_SECRET], [TOKEN, PROXY_SECRET]]);
	let reported = JSON.parse(log.find(entry => entry.startsWith("report "))!.slice(7));
	expect(reported).toMatchObject({
		lease: LEASE,
		attestation: { position: 2 },
		setup: { ok: true },
	});
	expect(log.slice(at("release 2"))).toEqual([
		"release 2",
		"stop",
		"helper detach",
		"scratch removed",
		log.at(-1)!,
	]);
});

test("a setup that fails publishes the clean checkout and stops the guest only when the build ends", async () => {
	let log: string[] = [];
	let guest = launcher(log, { setup: { code: 0, stdout: '{"ok":false,"step":2,"exitCode":7}\n' } });
	let { built } = steps(log, { launches: guest.fake });

	expect(await build(built)).toBe("reported");

	expect(log).not.toContain(`start ${id("trim")}`);
	expect(log).not.toContain("checkpoint 2");
	expect(log.indexOf("upload 1")).toBeLessThan(log.indexOf("stop"));
	expect(log.indexOf("stop")).toBeLessThan(log.indexOf("helper detach"));
	let reported = JSON.parse(log.find(entry => entry.startsWith("report "))!.slice(7));
	expect(reported.setup).toEqual({ ok: false, step: 2, exitCode: 7 });
	expect(reported.attestation).toEqual({ position: 1 });
});

test("a build that fails stops its guest before the helper lets the disk go, and reports the failure", async () => {
	for (
		let [failing, last] of [
			[{ clone: { code: 128 } }, `forget ${id("clone")}`],
			[{ checkout: { code: 1 } }, `forget ${id("checkout")}`],
			[{ setup: { code: 1 } }, `forget ${id("setup")}`],
			[{ clone: { code: 0, forget: "fails" } }, `forget ${id("clone")}`],
			[{ setup: SETUP_OK, trim: { code: 1 } }, `forget ${id("trim")}`],
		] as Array<[Record<string, Step>, string]>
	) {
		let log: string[] = [];
		let { built } = steps(log, { launches: launcher(log, failing).fake });

		expect(await build(built)).toBe("failed");

		expect(log.indexOf(last)).toBeGreaterThan(-1);
		expect(log.some(entry => entry.startsWith("upload"))).toBe(false);
		expect(log).toContain("stop");
		expect(log.lastIndexOf("stop")).toBeLessThan(log.indexOf("helper detach"));
		expect(log.at(-1)).toBe(`report ${JSON.stringify({ lease: LEASE, failed: true })}`);
	}
});

test("a forgotten clone step that fails ends the build before any later step starts", async () => {
	let log: string[] = [];
	let { built } = steps(log, {
		launches: launcher(log, { clone: { code: 0, forget: "fails" } }).fake,
	});

	expect(await build(built)).toBe("failed");

	expect(log.some(entry => entry.startsWith(`start ${id("checkout")}`))).toBe(false);
	expect(log.some(entry => entry.startsWith(`start ${id("setup")}`))).toBe(false);
	expect(log).not.toContain("checkpoint 1");
});

test("a machine that won't start still detaches its created disk with its attachment token, while a refused or invalid create-disk detaches nothing", async () => {
	let log: string[] = [];
	let { built, helperRequests } = steps(log, { startVm: "refused" });
	expect(await build(built)).toBe("failed");
	expect(log).not.toContain("stop");
	expect(log).toContain("helper detach");
	expect(log.indexOf("helper detach")).toBeLessThan(log.indexOf("scratch removed"));
	expect(helperRequests).toEqual([
		{ op: "create-disk", lease: { signed: "lease" } },
		{ op: "detach", imageId: BASE, attachment: ATTACHMENT },
	]);

	for (
		let options of [
			{ createDisk: "refused" as const },
			{ disk: "another-base" },
			{ attachment: null },
			{ attachment: "" },
			{ attachment: "0123456789ABCDEF0123456789abcdef" },
			{ attachment: "0123456789abcdef0123456789abcde" },
			{ attachment: "0123456789abcdef0123456789abcdef0" },
			{ attachment: 7 },
		]
	) {
		let failLog: string[] = [];
		let { built: failing, helperRequests: requests } = steps(failLog, options);
		expect(await build(failing), JSON.stringify(options)).toBe("failed");
		expect(failLog.some(entry => entry.startsWith("startVm"))).toBe(false);
		expect(failLog).not.toContain("stop");
		expect(failLog).not.toContain("helper detach");
		expect(failLog).toContain("scratch removed");
		expect(requests).toEqual([{ op: "create-disk", lease: { signed: "lease" } }]);
	}

	let malformed = guestBaseRuntime(
		steps([], { attachment: "SECRET_BAD_ATTACHMENT_1234567890" }).built,
	);
	let caught = await malformed.mount(new AbortController().signal).catch((error: unknown) => error);
	expect(caught).toBeInstanceOf(Error);
	expect((caught as Error).message).toBe(
		"The image helper returned an invalid disk attachment token.",
	);
	expect((caught as Error).message).not.toContain("SECRET_BAD_ATTACHMENT");
});

test(
	"a start that couldn't confirm its machine down is cleaned up at the build's end before the disk is let go, or the disk is kept",
	async () => {
		for (let [failures, released] of [[2, true], [9, false]] as const) {
			let log: string[] = [];
			let { built, helperRequests } = steps(log, {
				startVm: "unconfirmed",
				cleanupFailures: failures,
			});
			expect(await build(built), String(failures)).toBe("failed");
			let tried = log.filter(entry => entry === "cleanup").length;
			if (released) {
				// Tried again within the build's one teardown, until confirmed, then the disk goes.
				expect(tried).toBe(3);
				expect(log.indexOf("helper detach")).toBeGreaterThan(log.lastIndexOf("cleanup"));
				expect(helperRequests.at(-1)).toEqual({
					op: "detach",
					imageId: BASE,
					attachment: ATTACHMENT,
				});
				expect(log).not.toContain("kept");
			} else {
				// Never confirmed: a bounded number of tries, and the disk is kept, as the helper would refuse,
				// which the connector says in its own words.
				expect(tried).toBe(4);
				expect(log).not.toContain("helper detach");
				expect(log).toContain("kept");
			}
		}
	},
	60_000,
);

test(
	"a machine whose stop isn't confirmed is stopped again at the build's end before the disk is let go, or the disk is kept",
	async () => {
		for (let [failures, released] of [[2, true], [9, false]] as const) {
			let log: string[] = [];
			let { built } = steps(log, {
				launches: launcher(log, { clone: { code: 128 } }).fake,
				stopFailures: failures,
			});
			expect(await build(built), String(failures)).toBe("failed");
			let tried = log.filter(entry => entry === "stop").length;
			if (released) {
				expect(tried).toBe(3);
				expect(log.indexOf("helper detach")).toBeGreaterThan(log.lastIndexOf("stop"));
				expect(log).not.toContain("kept");
			} else {
				// Never confirmed: the build's one teardown tries a bounded number of times, keeps the
				// disk, and says so in the connector's own words.
				expect(tried).toBe(4);
				expect(log).not.toContain("helper detach");
				expect(log).toContain("kept");
			}
			expect(log.at(-1)).toBe(`report ${JSON.stringify({ lease: LEASE, failed: true })}`);
		}
	},
	60_000,
);

test("a checkout credential that has run out puts nothing in the guest", async () => {
	let log: string[] = [];
	let { built } = steps(log, { cloneLeft: -1 });

	expect(await build(built)).toBe("failed");

	expect(log.some(entry => entry.startsWith("put "))).toBe(false);
	expect(log.some(entry => entry.startsWith(`start ${id("clone")}`))).toBe(false);
});

test("the machine starts on the helper's disk with the engine's resources and its own name", async () => {
	let log: string[] = [];
	let { built } = steps(log, { launches: launcher(log, { setup: SETUP_OK }).fake });
	await build(built);
	expect(log).toContain(
		`startVm /run/pool/helper.sock ${
			JSON.stringify({ imageId: BASE, cpus: 4, memoryMiB: 8192, tap: true, launchId: id("vm") })
		}`,
	);
	expect(log.indexOf("helper create-disk")).toBeLessThan(
		log.findIndex(entry => entry.startsWith("startVm")),
	);
});

test("a guest step stopped by its signal is killed, then forgotten", async () => {
	let log: string[] = [];
	let { fake } = launcher(log, { setup: { code: null, exit: "never" } });
	let abort = new AbortController();
	let running = runInGuest(fake, id("setup"), { argv: ["true"], env: {}, cwd: "/" }, abort.signal);
	await Bun.sleep(10);
	abort.abort(new Error("The lease ended."));
	await expect(running).rejects.toThrow("The lease ended.");
	expect(log).toEqual([
		`start ${id("setup")}`,
		`attach ${id("setup")}`,
		`signal ${id("setup")} SIGKILL`,
		`forget ${id("setup")}`,
	]);
});

test("a guest step's output is counted in bytes, read whole, and not read at all when part of it was lost", async () => {
	let run = async (chunks: Buffer[], skip = false) => {
		let fake: GuestLaunches = {
			start: async () => {},
			async attach(_launch, _from, handlers) {
				queueMicrotask(() => {
					let offset = 0;
					for (let chunk of chunks) {
						handlers.output("stdout", chunk, offset);
						offset += chunk.byteLength;
					}
					if (skip) handlers.skipped?.("stdout", offset, offset + 10);
					handlers.exit({ code: 0, signal: null });
				});
			},
			signal: async () => {},
			put: async () => {},
			forget: async () => {},
		};
		return runInGuest(
			fake,
			id("setup"),
			{ argv: ["true"], env: {}, cwd: "/" },
			new AbortController().signal,
		);
	};
	// 2,500 two-byte characters in each chunk: 5,000 bytes in all, past the 4,096 read.
	let wide = Buffer.from("é".repeat(1_250));
	expect(await run([wide, wide])).toEqual({ code: 0, stdout: "", truncated: true });
	// A character split across two chunks is read whole.
	let split = Buffer.from('{"ok":true,"x":"é"}\n');
	let at = split.indexOf(0xc3) + 1;
	expect(await run([split.subarray(0, at), split.subarray(at)])).toEqual({
		code: 0,
		stdout: '{"ok":true,"x":"é"}\n',
		truncated: false,
	});
	expect(await run([Buffer.from('{"ok":true}\n')], true)).toEqual({
		code: 0,
		stdout: "",
		truncated: true,
	});
});

test("a guest step's environment reaches the network only through the proxy", () => {
	expect(guestEnv({ proxy: "http://172.29.0.5:3128" })).toEqual({
		PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
		HOME: "/root",
		LANG: "C.UTF-8",
		HTTPS_PROXY: "http://172.29.0.5:3128",
		HTTP_PROXY: "http://172.29.0.5:3128",
		ALL_PROXY: "http://172.29.0.5:3128",
		https_proxy: "http://172.29.0.5:3128",
		http_proxy: "http://172.29.0.5:3128",
		all_proxy: "http://172.29.0.5:3128",
		NO_PROXY: GUEST_NO_PROXY,
		no_proxy: GUEST_NO_PROXY,
	});
});

test("the guest's clone fetches the commit into a repository with nothing checked out, made whole", () => {
	let folder = mkdtempSync(join(tmpdir(), "chopin-guest-clone-"));
	try {
		let git = (cwd: string, ...args: string[]) =>
			execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
				cwd,
				encoding: "utf8",
				env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
			}).trim();
		let origin = join(folder, "origin");
		execFileSync("git", ["init", "-q", "-b", "main", origin]);
		execFileSync("sh", ["-c", "echo one > a.txt"], { cwd: origin });
		git(origin, "add", "a.txt");
		git(origin, "commit", "-q", "-m", "one");
		let first = git(origin, "rev-parse", "HEAD");
		// A commit no branch names: the clone gets it only by fetching it.
		git(origin, "checkout", "-q", "--detach");
		execFileSync("sh", ["-c", "echo two > a.txt"], { cwd: origin });
		git(origin, "commit", "-q", "-am", "two");
		let loose = git(origin, "rev-parse", "HEAD");
		git(origin, "checkout", "-q", "main");
		git(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
		let target = join(folder, "work", "Hello-World");
		let run = () =>
			execFileSync("sh", ["-c", GUEST_CLONE, "sh", `file://${origin}`, target, loose], {
				encoding: "utf8",
				env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
				stdio: ["ignore", "pipe", "pipe"],
			});

		// A copy an earlier try left half made is replaced, not cloned into.
		mkdirSync(`${target}.part`, { recursive: true });
		writeFileSync(join(`${target}.part`, "left"), "from an earlier try");
		run();

		expect(readdirSync(target)).toEqual([".git"]);
		expect(git(target, "cat-file", "-t", loose)).toBe("commit");
		expect(git(target, "cat-file", "-t", first)).toBe("commit");
		expect(existsSync(`${target}.part`)).toBe(false);
		expect(readFileSync(join(target, ".git", "config"), "utf8")).toContain(`file://${origin}`);
		expect(run).toThrow();
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
});

test("a publish with values to scan lists them in a private file it removes afterwards", async () => {
	let folder = mkdtempSync(join(tmpdir(), "chopin-base-scan-"));
	try {
		let calls: string[][] = [];
		let seen: unknown;
		let checkpoint = await engineCheckpoint({
			host: { images: "/srv/images" } as never,
			imagePath: "/srv/images/b.img",
			job: { repository: "octocat/Hello-World", commit: COMMIT },
			scratch: () => folder,
			renew: async () => ({
				url: "https://acct.blob.core.windows.net/c/r/_bases/b",
				credential: { type: "azure-sas", sas: "sv=1", expiresAt: "2026-12-06T13:00:00.000Z" },
				deadline: performance.now() + 60_000,
			}),
			runEngine: async args => {
				calls.push(args);
				if (args[0] === "checkpoint") {
					return { handle: "h-1", attestation: { sig: "s" }, position: 2 };
				}
				let scan = args[args.indexOf("--scan-secrets-file") + 1]!;
				seen = JSON.parse(readFileSync(scan, "utf8"));
				return { base: { baseId: `base-${"c".repeat(32)}`, rawSha256: SHA, compactSha256: SHA } };
			},
			secrets: [TOKEN],
		}, new AbortController().signal);
		await checkpoint.upload(new AbortController().signal);

		let publish = calls.find(args => args[0] === "publish")!;
		expect(publish.slice(-2)).toEqual(["--scan-secrets-file", join(folder, "scan.json")]);
		expect(seen).toEqual({ values: [TOKEN] });
		expect(readdirSync(folder)).toEqual([]);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
});

test("each guest step runs as it's written: the clone with the token's helper and no redirects or prompts, the checkout, the setup in the repository, and the trim", async () => {
	let log: string[] = [];
	let guest = launcher(log, { setup: SETUP_OK });
	let { built } = steps(log, { launches: guest.fake });

	expect(await build(built)).toBe("reported");

	// The session's proxy, with its secret, is each step's way out.
	let env = guestEnv({ proxy: `http://chopin:${PROXY_SECRET}@172.29.0.1:3128` });
	let clone = guest.started.get(id("clone"))!;
	expect(clone.argv).toEqual([
		"sh",
		"-c",
		GUEST_CLONE,
		"sh",
		"https://github.com/octocat/Hello-World.git",
		"/work/Hello-World",
		COMMIT,
	]);
	expect(clone.cwd).toBe("/");
	expect(clone.env).toMatchObject({ ...env, GIT_TERMINAL_PROMPT: "0" });
	let configs = Object.fromEntries(
		Object.keys(clone.env).filter(key => /^GIT_CONFIG_KEY_\d+$/.test(key)).map(key => [
			clone.env[key],
			clone.env[key.replace("KEY", "VALUE")],
		]),
	);
	expect(configs["http.followRedirects"]).toBe("false");
	expect(guest.started.get(id("checkout"))).toEqual({
		argv: ["git", "-C", "/work/Hello-World", "checkout", "-q", "--detach", COMMIT],
		env,
		cwd: "/",
	});
	let setup = guest.started.get(id("setup"))!;
	expect(setup.argv.slice(0, 3)).toEqual([
		"/opt/chopin/node/bin/node",
		"--input-type=module",
		"--eval",
	]);
	expect(setup.argv.slice(4)).toEqual(["/opt/chopin/atomic/index.js", "octocat/Hello-World"]);
	expect(setup).toMatchObject({ env, cwd: "/work/Hello-World" });
	expect(guest.started.get(id("trim"))).toEqual({
		argv: ["sh", "-c", "fstrim -a >&2 || true; sync"],
		env,
		cwd: "/",
	});
});

test("a step the guest can't finish fails the build saying which", async () => {
	let signal = new AbortController().signal;
	for (
		let [failing, step, message] of [
			[{ clone: { code: 128 } }, "clone", "Couldn't clone octocat/Hello-World in the guest."],
			[{ checkout: { code: 1 } }, "clone", "The repository wasn't checked out in the guest."],
			[{ setup: { code: 1 } }, "setup", "The guest couldn't run the repository's setup."],
			[{ setup: SETUP_OK, trim: { code: 1 } }, "setup", "The guest couldn't flush its disk."],
			[
				{ setup: { code: 0, stdout: `${"installing...\n".repeat(400)}{"ok":true}\n` } },
				"setup",
				"The repository's setup printed more than 4096 bytes where only its result goes, so its result couldn't be read.",
			],
		] as Array<[Record<string, Step>, "clone" | "setup", string]>
	) {
		let log: string[] = [];
		let runtime = guestBaseRuntime(steps(log, { launches: launcher(log, failing).fake }).built);
		await runtime.mount(signal);
		if (step === "setup") await runtime.clone(signal);
		await expect(runtime[step](signal), message).rejects.toThrow(message);
	}
	let log: string[] = [];
	let runtime = guestBaseRuntime(steps(log).built);
	await expect(runtime.clone(signal)).rejects.toThrow(
		"The base build's guest machine isn't running.",
	);
	await expect(runtime.setup(signal)).rejects.toThrow(
		"The base build's guest machine isn't running.",
	);
	let other = guestBaseRuntime(steps([], { disk: "another-base" }).built);
	await expect(other.mount(signal)).rejects.toThrow(
		"The image helper returned the wrong base disk.",
	);
	let expired = guestBaseRuntime(steps([], { cloneLeft: -1 }).built);
	await expired.mount(signal);
	await expect(expired.clone(signal)).rejects.toThrow("Chopin's checkout credential expired.");
});

test("a guest step's stdout is read up to its last allowed byte, and its stderr, kept or lost, never counts", async () => {
	let run = async (handle: (handlers: GuestOutput) => void) => {
		let fake: GuestLaunches = {
			start: async () => {},
			async attach(_launch, from, handlers) {
				expect(from).toEqual({ stdout: 0, stderr: 0 });
				queueMicrotask(() => {
					handle(handlers);
					handlers.exit({ code: 0, signal: null });
				});
			},
			signal: async () => {},
			put: async () => {},
			forget: async () => {},
		};
		return runInGuest(
			fake,
			id("setup"),
			{ argv: ["true"], env: {}, cwd: "/" },
			new AbortController().signal,
		);
	};
	let full = "x".repeat(4095) + "\n";
	expect(await run(handlers => handlers.output("stdout", Buffer.from(full), 0))).toEqual({
		code: 0,
		stdout: full,
		truncated: false,
	});
	expect(
		await run(handlers => {
			handlers.output("stderr", Buffer.alloc(8192, 0x41), 0);
			handlers.skipped?.("stderr", 0, 100);
			handlers.output("stdout", Buffer.from('{"ok":true}\n'), 0);
		}),
	).toEqual({ code: 0, stdout: '{"ok":true}\n', truncated: false });
});

test("a guest step whose build is already stopped never starts, and is forgotten all the same", async () => {
	let log: string[] = [];
	let { fake } = launcher(log);
	await expect(
		runInGuest(
			fake,
			id("setup"),
			{ argv: ["true"], env: {}, cwd: "/" },
			AbortSignal.abort(new Error("Stopped.")),
		),
	).rejects.toThrow("Stopped.");
	expect(log).toEqual([`forget ${id("setup")}`]);
});

test("a build's end stops the guest and has the helper let go only of a disk this build made, and an already detached disk isn't an error", async () => {
	let signal = new AbortController().signal;
	// Nothing made: no disk to let go.
	let log: string[] = [];
	await guestBaseRuntime(steps(log).built).detach();
	expect(log).toEqual(["scratch removed"]);
	for (
		let [answer, outcome, expectedMessage] of [
			[
				new ConnectorError("pool-image-not-attached", "The pool image is already detached."),
				"resolves",
				"",
			],
			[
				new ConnectorError("pool-image-helper", "The helper isn't running."),
				"rejects",
				"The helper isn't running.",
			],
			[
				new ConnectorError(
					"pool-image-helper",
					"The pool image helper refused detach (other-owner). Check the helper's service logs.",
				),
				"rejects",
				"other-owner",
			],
		] as const
	) {
		let log: string[] = [];
		let seen: Array<Record<string, unknown>> = [];
		let { built } = steps(log);
		built.askHelper = async request => {
			seen.push(request);
			log.push(`helper ${request.op}`);
			if (request.op === "detach") throw answer;
			return { imageId: BASE, attachment: ATTACHMENT };
		};
		let runtime = guestBaseRuntime(built);
		await runtime.mount(signal);
		let detached = runtime.detach();
		if (outcome === "resolves") await detached;
		else await expect(detached).rejects.toThrow(expectedMessage);
		expect(log.slice(-3), answer.code).toEqual(["stop", "helper detach", "scratch removed"]);
		expect(seen).toEqual([
			{ op: "create-disk", lease: { signed: "lease" } },
			{ op: "detach", imageId: BASE, attachment: ATTACHMENT },
		]);
		// Once confirmed detached (including not-attached), a repeat detach never sends a stale token.
		if (outcome === "resolves") {
			await runtime.detach();
			expect(seen).toHaveLength(2);
		}
	}
	// Confirmed detach also clears ownership so a second detach sends nothing to the helper.
	let repeatLog: string[] = [];
	let { built: repeatBuilt, helperRequests: repeatRequests } = steps(repeatLog);
	let repeatRuntime = guestBaseRuntime(repeatBuilt);
	await repeatRuntime.mount(signal);
	await repeatRuntime.detach();
	await repeatRuntime.detach();
	expect(repeatRequests).toEqual([
		{ op: "create-disk", lease: { signed: "lease" } },
		{ op: "detach", imageId: BASE, attachment: ATTACHMENT },
	]);
});

test(
	"a revocation GitHub doesn't confirm is tried three times, a second and then two apart, and then fails saying the setup didn't run",
	async () => {
		let answers: number[] = [];
		let asked = 0;
		let answer = () => {
			asked++;
			return new Response(null, { status: answers.shift() ?? 503 });
		};
		await withGitHubApi(answer, async () => {
			answers = [503, 502, 204];
			let started = performance.now();
			await revokeUntilEnded(TOKEN, new AbortController().signal);
			expect(asked).toBe(3);
			expect(performance.now() - started).toBeGreaterThanOrEqual(2_900);

			asked = 0;
			answers = [];
			let failed = revokeUntilEnded(TOKEN, new AbortController().signal);
			await expect(failed).rejects.toThrow(
				"GitHub didn't confirm the checkout credential ended, so the repository's setup didn't run.",
			);
			let cause = await failed.catch((error: Error) => error.cause);
			expect(String(cause)).toContain("503");
			expect(asked).toBe(3);

			asked = 0;
			let stop = new AbortController();
			let stopped = revokeUntilEnded(TOKEN, stop.signal);
			await Bun.sleep(100);
			stop.abort(new Error("The lease ended."));
			await expect(stopped).rejects.toThrow("GitHub didn't confirm the checkout credential ended");
			expect(asked).toBe(1);
		});
	},
	20_000,
);

test("a machine the helper refuses to start is refused by name, with its code", () => {
	let refused = new VmRefused("boot-timeout", "The guest didn't boot.");
	expect(refused).toBeInstanceOf(Error);
	expect(refused.name).toBe("VmRefused");
	expect(refused.code).toBe("boot-timeout");
});

/**
 * A whole guest base build on this host's stand-ins: Atomic's engine as a script, the image helper on a socket,
 * Chopin and GitHub on loopback, and a guest machine whose launcher runs nothing. `publish` is the engine's exit
 * code for its publish, and `result` how Chopin answers the report.
 */
async function wholeBuild(options: {
	publish: number;
	result: "confirm" | "taken" | "refuse";
	attachment?: string;
}) {
	let attachment = "attachment" in options ? options.attachment : ATTACHMENT;
	let dir = mkdtempSync(join(tmpdir(), "chopin-guest-base-"));
	let staging = join(dir, "staging");
	mkdirSync(staging, { mode: 0o700 });
	let engine = join(dir, "atomic");
	writeFileSync(
		engine,
		[
			"#!/bin/sh",
			`printf '%s\\n' "$*" >> '${join(dir, "engine.log")}'`,
			`pwd >> '${join(dir, "cwd.log")}'`,
			'case "$3" in',
			`  checkpoint) n=$(($(cat '${join(dir, "n")}' 2>/dev/null || echo 0) + 1)); echo $n > '${
				join(dir, "n")
			}'`,
			'    printf \'{"handle":"h-%s","attestation":{"n":%s},"position":%s}\\n\' $n $n $n ;;',
			`  publish) [ ${options.publish} = 0 ] || exit ${options.publish}`,
			`    printf '{"base":{"baseId":"base-${
				"c".repeat(32)
			}","rawSha256":"${SHA}","compactSha256":"${SHA}"}}\\n' ;;`,
			"  *) echo '{}' ;;",
			"esac",
			"",
		].join("\n"),
	);
	chmodSync(engine, 0o755);
	let asked: Array<Record<string, unknown>> = [];
	let helper = join(dir, "helper.sock");
	let server = createServer(socket => {
		socket.once("data", data => {
			let request = JSON.parse(data.toString()) as Record<string, unknown>;
			asked.push(request);
			if (request.op === "detach") {
				if (attachment !== undefined && request.attachment !== attachment) {
					socket.end(`${JSON.stringify({ ok: false, op: "detach", code: "other-owner" })}\n`);
					return;
				}
				if (attachment === undefined && "attachment" in request) {
					socket.end(`${JSON.stringify({ ok: false, op: "detach", code: "malformed" })}\n`);
					return;
				}
			}
			let extra = request.op === "create-disk"
				? { imageId: BASE, ...(attachment !== undefined ? { attachment } : {}) }
				: {};
			socket.end(`${JSON.stringify({ ok: true, op: request.op, ...extra })}\n`);
		});
	});
	await new Promise<void>(done => server.listen(helper, done));
	let reports: unknown[] = [];
	let chopin = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			let report = await request.json() as Record<string, unknown>;
			reports.push(report);
			if (options.result === "refuse") return new Response(null, { status: 409 });
			if ("failed" in report || options.result === "taken") {
				return new Response(null, { status: 204 });
			}
			return Response.json({
				base: {
					id: BASE,
					contentId: report.contentId,
					rawSha256: SHA,
					compactSha256: SHA,
					kind: "blueprint",
				},
			});
		},
	});
	let text = "";
	let stream = { isTTY: false, write: (value: string) => text += value };
	let log: string[] = [];
	let guest = launcher(log, { setup: SETUP_OK });
	try {
		await withGitHubApi(() => new Response(null, { status: 204 }), () =>
			runGuestBase(
				{
					url: chopin.url.origin,
					machine: "machine-credential",
					output: createOutput(stream, stream, {}),
					guests: { cpus: 2, memoryMiB: 2048, startVm: async () => session(log, guest.fake) },
				} as never,
				{ engine, helper, images: join(dir, "images"), staging } as never,
				{
					leaseId: LEASE,
					baseId: BASE,
					lease: { signed: "lease" },
					repository: "octocat/Hello-World",
					commit: COMMIT,
					clone: { token: TOKEN, deadline: performance.now() + 60_000 },
					deadline: performance.now() + 60 * 60_000,
				} as never,
				new AbortController().signal,
				async () => ({
					url: "https://acct.blob.core.windows.net/c/r/_bases/b",
					credential: { type: "azure-sas", sas: "sv=1", expiresAt: "2026-12-06T13:00:00.000Z" },
					deadline: performance.now() + 60_000,
				}),
			));
		let engineCalls = readFileSync(join(dir, "engine.log"), "utf8").trim().split("\n");
		let folders = readFileSync(join(dir, "cwd.log"), "utf8").trim().split("\n");
		return { dir, text, asked, reports, engineCalls, folders, log, staging: readdirSync(staging) };
	} finally {
		await chopin.stop(true);
		server.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

test.skipIf(process.platform !== "linux")(
	"a guest base build runs whole: the helper's disk, the engine's checkpoints, a publish that scans for the token, Chopin's confirmation, and nothing left behind",
	async () => {
		let built = await wholeBuild({ publish: 0, result: "confirm" });

		expect(built.text).toBe("");
		expect(built.asked).toEqual([
			{ op: "create-disk", lease: { signed: "lease" } },
			{ op: "detach", imageId: BASE, attachment: ATTACHMENT },
		]);
		expect(JSON.stringify({
			text: built.text,
			reports: built.reports,
			engineCalls: built.engineCalls,
			log: built.log,
		})).not.toContain(ATTACHMENT);
		expect(built.engineCalls.map(call => call.split(" ").slice(0, 3).join(" "))).toEqual([
			"snapshots host checkpoint",
			"snapshots host release",
			"snapshots host checkpoint",
			"snapshots host publish",
			"snapshots host release",
		]);
		let publish = built.engineCalls.find(call => call.includes(" publish "))!;
		expect(publish).toContain(" --scan-secrets-file ");
		expect(publish).toContain(
			" --repo-url https://github.com/octocat/Hello-World.git --head " + COMMIT,
		);
		expect(built.engineCalls[0]).toBe(
			`snapshots host checkpoint --mount-helper-image-dir ${built.dir}/images --image ${built.dir}/images/${BASE}.img --mount-helper ${built.dir}/helper.sock --json`,
		);
		expect(built.reports).toHaveLength(1);
		expect(built.reports[0]).toMatchObject({
			lease: LEASE,
			contentId: `base-${"c".repeat(32)}`,
			setup: { ok: true },
		});
		expect(built.staging, "the build's private folder goes").toEqual([]);
		// Every engine call ran in the build's one private folder, made in the staging folder for this build.
		expect(new Set(built.folders).size).toBe(1);
		expect(dirname(built.folders[0]!)).toBe(join(built.dir, "staging"));
		expect(built.log).toContain("stop");

		// Rolling upgrade: an older helper omits attachment on create-disk and rejects extra fields on detach.
		let legacy = await wholeBuild({ publish: 0, result: "confirm", attachment: undefined });
		expect(legacy.text).toBe("");
		expect(legacy.asked).toEqual([
			{ op: "create-disk", lease: { signed: "lease" } },
			{ op: "detach", imageId: BASE },
		]);
	},
	30_000,
);

test.skipIf(process.platform !== "linux")(
	"a guest base build that fails, or whose result Chopin doesn't confirm, says so in the machine's log",
	async () => {
		let failed = await wholeBuild({ publish: 1, result: "taken" });
		expect(failed.reports).toEqual([{ lease: LEASE, failed: true }]);
		expect(failed.text).toContain(
			"This machine didn't make a repository base in a guest machine. Check the pool image helper, the guest machine's console, the repository, and the snapshot store.",
		);

		let unconfirmed = await wholeBuild({ publish: 0, result: "refuse" });
		expect(unconfirmed.text).toContain(
			"This machine couldn't confirm its base build result with Chopin. Check the server's pool logs.",
		);
		expect(unconfirmed.text).not.toContain("didn't make a repository base");
		for (let build of [failed, unconfirmed]) expect(build.staging).toEqual([]);
	},
	30_000,
);

test("a guest step stopped while it starts, or whose output can't be followed, is killed, ends at once and is forgotten", async () => {
	let log: string[] = [];
	let attached: GuestOutput | undefined;
	let fake: GuestLaunches = {
		async start(launch) {
			log.push(`start ${launch}`);
			await Bun.sleep(30);
		},
		async attach(launch, _from, handlers) {
			log.push(`attach ${launch}`);
			if (launch.endsWith("lost")) throw new Error("The launcher's connection ended.");
			attached = handlers;
		},
		async signal(launch, signal) {
			log.push(`signal ${launch} ${signal}`);
			queueMicrotask(() => attached?.exit({ code: null, signal }));
		},
		put: async () => {},
		async forget(launch) {
			log.push(`forget ${launch}`);
		},
	};
	let abort = new AbortController();
	let starting = runInGuest(fake, id("setup"), { argv: ["true"], env: {}, cwd: "/" }, abort.signal);
	await Bun.sleep(5);
	abort.abort(new Error("The lease ended."));
	await expect(starting).rejects.toThrow("The lease ended.");
	expect(log).toEqual([
		`start ${id("setup")}`,
		`attach ${id("setup")}`,
		`signal ${id("setup")} SIGKILL`,
		`forget ${id("setup")}`,
	]);

	log = [];
	let started = performance.now();
	await expect(
		runInGuest(
			fake,
			id("lost"),
			{ argv: ["true"], env: {}, cwd: "/" },
			new AbortController().signal,
		),
	)
		.rejects.toThrow("The launcher's connection ended.");
	// It is killed by its id all the same, without waiting for an end it can't see.
	expect(log).toEqual([
		`start ${id("lost")}`,
		`attach ${id("lost")}`,
		`signal ${id("lost")} SIGKILL`,
		`forget ${id("lost")}`,
	]);
	expect(performance.now() - started).toBeLessThan(1_000);
});

test("a clone still running when Chopin's checkout credential runs out is stopped there", async () => {
	let log: string[] = [];
	let runtime = guestBaseRuntime(
		steps(log, {
			launches: launcher(log, { clone: { code: null, exit: "never" } }).fake,
			cloneLeft: 200,
		}).built,
	);
	let signal = new AbortController().signal;
	await runtime.mount(signal);
	await expect(runtime.clone(signal)).rejects.toThrow();
	expect(log).toContain(`signal ${id("clone")} SIGKILL`);
	expect(log).not.toContain("revoke clone token");
});

test("a step the launcher started but whose start answer was lost is killed by its launch id, so it doesn't outlive the call", async () => {
	let log: string[] = [];
	let running = new Set<string>();
	let fake: GuestLaunches = {
		async start(launch) {
			log.push(`start ${launch}`);
			running.add(launch);
			throw new Error("The launcher's answer to start was lost.");
		},
		async attach(launch) {
			log.push(`attach ${launch}`);
		},
		async signal(launch, signal) {
			log.push(`signal ${launch} ${signal}`);
			running.delete(launch);
		},
		put: async () => {},
		async forget(launch) {
			log.push(`forget ${launch}`);
		},
	};
	let begun = performance.now();
	await expect(
		runInGuest(
			fake,
			id("setup"),
			{ argv: ["true"], env: {}, cwd: "/" },
			new AbortController().signal,
		),
	)
		.rejects.toThrow("The launcher's answer to start was lost.");
	expect(running.size, "the step the launcher started has ended").toBe(0);
	expect(log).toEqual([
		`start ${id("setup")}`,
		`signal ${id("setup")} SIGKILL`,
		`forget ${id("setup")}`,
	]);
	expect(performance.now() - begun, "no end is waited for that can't be seen").toBeLessThan(1_000);
});

/** A launcher stand-in: each step's own behaviour, every call logged with `name`. */
function stand(log: string[], name: string, steps: Partial<GuestLaunches> = {}) {
	let named = (what: string) => (launch: string, extra?: string) =>
		log.push(`${name} ${what} ${launch}${extra ? ` ${extra}` : ""}`);
	let fake: GuestLaunches & { close(): void } = {
		start: steps.start ?? (async launch => void named("start")(launch)),
		attach: steps.attach ?? (async launch => void named("attach")(launch)),
		signal: steps.signal ?? (async (launch, signal) => void named("signal")(launch, signal)),
		put: async () => {},
		forget: steps.forget ?? (async launch => void named("forget")(launch)),
		close: () => void log.push(`${name} close`),
	};
	return fake;
}

const lostStart = () =>
	new GuestChannelError("timeout", "The guest launcher didn't answer start within 10000 ms.");
const broken = () => new GuestChannelError("closed", "The guest launcher's connection closed.");

test("a killed step the launcher still reports running is forgotten once it has ended", async () => {
	let log: string[] = [];
	let running = false;
	let forgets = 0;
	let own = stand(log, "own", {
		async start(launch) {
			log.push(`own start ${launch}`);
			running = true;
			throw lostStart();
		},
		async signal(launch, signal) {
			log.push(`own signal ${launch} ${signal}`);
			// The launcher answers at once; the process ends a moment later.
			void Bun.sleep(150).then(() => running = false);
		},
		async forget(launch) {
			forgets++;
			if (running) {
				throw new GuestChannelError("refused", `Launch ${launch} still runs.`, "running");
			}
			log.push(`own forget ${launch}`);
		},
	});
	await expect(
		runInGuest(
			own,
			id("setup"),
			{ argv: ["true"], env: {}, cwd: "/" },
			new AbortController().signal,
		),
	)
		.rejects.toThrow("The guest launcher didn't answer start within 10000 ms.");
	expect(log).toEqual([
		`own start ${id("setup")}`,
		`own signal ${id("setup")} SIGKILL`,
		`own forget ${id("setup")}`,
	]);
	expect(forgets).toBeGreaterThan(1);
});

test("no forget is asked again once the stop allowance has passed, even when the launcher's refusal came just before it", async () => {
	jest.useFakeTimers();
	try {
		let began = performance.now();
		let asked: number[] = [];
		let own = stand([], "own", {
			start: async () => {
				throw lostStart();
			},
			async forget(launch) {
				asked.push(performance.now() - began);
				// The launcher answers that the step still runs 50 ms before the allowance ends.
				jest.advanceTimersByTime(9_950);
				throw new GuestChannelError("refused", `Launch ${launch} still runs.`, "running");
			},
		});
		let call = runInGuest(
			own,
			id("setup"),
			{ argv: ["true"], env: {}, cwd: "/" },
			new AbortController().signal,
		)
			.catch((caught: unknown) => caught);
		// Lets each wait between forgets pass: 10 s in all, besides the launcher's own answers.
		for (let turn = 0; turn < 100; turn++) {
			for (let tick = 0; tick < 20; tick++) await Promise.resolve();
			jest.advanceTimersByTime(100);
		}
		let error = await call;
		expect(asked).toEqual([0]);
		expect(error).toBeInstanceOf(GuestStepUnconfirmed);
		expect(String((error as GuestStepUnconfirmed).cause)).toContain("still runs");
		expect(String((error as GuestStepUnconfirmed).failure)).toContain("didn't answer start");
	} finally {
		jest.useRealTimers();
	}
});

test("a step whose launcher connection broke is killed and forgotten over a fresh connection, and the step's own failure is what the call says", async () => {
	let log: string[] = [];
	let own = stand(log, "own", {
		async start(launch) {
			log.push(`own start ${launch}`);
			throw lostStart();
		},
		signal: async () => {
			throw broken();
		},
		forget: async () => {
			throw broken();
		},
	});
	let fresh = stand(log, "fresh");
	await expect(
		runInGuest(
			own,
			id("setup"),
			{ argv: ["true"], env: {}, cwd: "/" },
			new AbortController().signal,
			async () => fresh,
		),
	).rejects.toThrow("The guest launcher didn't answer start within 10000 ms.");
	expect(log).toEqual([
		`own start ${id("setup")}`,
		`fresh signal ${id("setup")} SIGKILL`,
		`fresh forget ${id("setup")}`,
		"fresh close",
	]);
});

test("a step no connection can confirm was killed and forgotten makes the call say the guest must be stopped", async () => {
	let own = () =>
		stand([], "own", {
			start: async () => {
				throw lostStart();
			},
			signal: async () => {
				throw broken();
			},
			forget: async () => {
				throw broken();
			},
		});
	for (
		let relaunch of [
			undefined,
			async () => {
				throw new Error("The helper couldn't reach the guest's launcher.");
			},
		]
	) {
		let call = runInGuest(
			own(),
			id("setup"),
			{ argv: ["true"], env: {}, cwd: "/" },
			new AbortController().signal,
			relaunch,
		);
		let error = await call.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(GuestStepUnconfirmed);
		expect((error as GuestStepUnconfirmed).launch).toBe(id("setup"));
		expect(String((error as GuestStepUnconfirmed).failure)).toContain("didn't answer start");
		expect((error as Error).message).toBe(
			`The guest's launcher couldn't confirm step ${
				id("setup")
			} was killed and forgotten. Stop the guest machine before anything else runs in it.`,
		);
	}
	// The launcher's own refusal is final: no other connection would hear otherwise.
	let log: string[] = [];
	let refusing = stand(log, "own", {
		start: async () => {
			throw lostStart();
		},
		forget: async launch => {
			throw new GuestChannelError("refused", `The launcher can't forget ${launch}.`, "failed");
		},
	});
	let fresh = stand(log, "fresh");
	await expect(
		runInGuest(
			refusing,
			id("setup"),
			{ argv: ["true"], env: {}, cwd: "/" },
			new AbortController().signal,
			async () => fresh,
		),
	).rejects.toBeInstanceOf(GuestStepUnconfirmed);
	expect(log.some(entry => entry.startsWith("fresh"))).toBe(false);
});

test.skipIf(process.platform !== "linux")(
	"a pool builder given connect's key folder builds a base Chopin seals under a key, the key handed to the engine's publish in a file of that folder alone",
	async () => {
		let dir = realpathSync(mkdtempSync(join(tmpdir(), "chopin-sealed-base-")));
		let keys = mkdtempSync("/dev/shm/chopin-sealed-base-keys-");
		let root = join(dir, "snapshots");
		mkdirSync(join(root, "engine", "bin"), { recursive: true });
		mkdirSync(join(root, "staging"), { mode: 0o700 });
		let engine = join(root, "engine", "bin", "atomic");
		let published = join(dir, "published");
		// The engine: its help lists the key files, and its publish says where its key was, and what.
		writeFileSync(
			engine,
			[
				"#!/bin/sh",
				'case "$3" in',
				"  save) printf '  [--encryption-key-file <path>] [--base-encryption-key-file <path>]\\n' ;;",
				`  checkpoint) n=$(($(cat '${join(dir, "n")}' 2>/dev/null || echo 0) + 1)); echo $n > '${
					join(dir, "n")
				}'`,
				'    printf \'{"handle":"h-%s","attestation":{"n":%s},"position":%s}\\n\' $n $n $n ;;',
				'  publish) key=; while [ $# -gt 0 ]; do [ "$1" = --encryption-key-file ] && key=$2; shift; done',
				`    [ -n "$key" ] && printf '%s %s %s\\n' "$key" "$(stat -c %a "$key")" "$(od -An -v -tx1 "$key" | tr -d ' \\n')" > '${published}'`,
				`    printf '{"base":{"baseId":"base-${
					"c".repeat(32)
				}","rawSha256":"${SHA}","compactSha256":"${SHA}"}}\\n' ;;`,
				"  *) echo '{}' ;;",
				"esac",
				"",
			].join("\n"),
		);
		chmodSync(engine, 0o755);
		let helper = join(root, "images.sock");
		let server = createServer(socket => {
			socket.once("data", data => {
				let request = JSON.parse(data.toString()) as Record<string, unknown>;
				let extra = request.op === "create-disk" ? { imageId: BASE, attachment: ATTACHMENT } : {};
				socket.end(`${JSON.stringify({ ok: true, op: request.op, ...extra })}\n`);
			});
		});
		await new Promise<void>(done => server.listen(helper, done));
		let key = Buffer.alloc(32, 7);
		let half = new Date(Date.now() + 30 * 60_000).toISOString();
		// The same job each time it is asked, as a lease renewed is.
		let job = {
			lease: { signed: "lease" },
			leaseId: LEASE,
			baseId: BASE,
			commit: COMMIT,
			os: "linux",
			image: "v1",
			expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
			expiresInMs: 60 * 60_000,
			repository: { id: "R_kgDOabc123", owner: "octocat", name: "Hello-World" },
			github: { token: TOKEN, expiresAt: half },
			store: {
				url: `https://acct.blob.core.windows.net/c/R_kgDOabc123/_bases/${BASE}`,
				host: "acct.blob.core.windows.net",
				credential: { type: "azure-sas", sas: "sv=1", expiresAt: half },
			},
			encryption: { base: { version: 1, key: key.toString("base64url") } },
		};
		let reports: Array<Record<string, unknown>> = [];
		let chopin = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			async fetch(request) {
				let path = new URL(request.url).pathname;
				if (path === "/api/connector/version") {
					return Response.json({ snapshotImages: true, baseBuilds: true });
				}
				if (path === "/api/connector/base-build") return Response.json(job);
				let report = await request.json() as Record<string, unknown>;
				reports.push(report);
				if ("failed" in report) return new Response(null, { status: 204 });
				return Response.json({
					base: {
						id: BASE,
						contentId: report.contentId,
						rawSha256: SHA,
						compactSha256: SHA,
						kind: "blueprint",
					},
				});
			},
		});
		// This machine as a pool image keeps it: its snapshot tools root's, swap off, no core dumps,
		// and its key folder in memory.
		let { lstat, statfs, swaps, corePattern, limits } = HOST_FACTS;
		let real = { lstat, statfs, swaps, corePattern, limits };
		let rootOwned = (path: string) =>
			path === helper || path === engine || root.startsWith(path)
			|| path.startsWith(`${root}/engine`);
		Object.assign(HOST_FACTS, {
			lstat: (path: string) => {
				let found = real.lstat(path);
				if (!rootOwned(path)) return found;
				return Object.assign(Object.create(Object.getPrototypeOf(found)), found, {
					uid: 0,
					mode: (found.mode & ~0o7777) | (path === helper ? 0o660 : 0o755),
					isSocket: () => path === helper,
				});
			},
			statfs: (path: string) => ({ type: path.startsWith(keys) ? 0x01021994 : 0xef53 }),
			swaps: () => "Filename\tType\tSize\tUsed\tPriority\n",
			corePattern: () => "core\n",
			limits: () => "Max core file size        0                    0                    bytes\n",
		});
		let text = "";
		let stream = { isTTY: false, write: (value: string) => text += value };
		let log: string[] = [];
		let guest = launcher(log, { setup: SETUP_OK });
		try {
			// As connect does: its engine's answer on key files is in before it claims anything.
			expect(await engineReadsKeyFiles(engine)).toBe(true);
			let builder = poolBaseBuilder({
				url: chopin.url.origin,
				machine: "machine-credential",
				image: { snapshotRoot: root, imageHelper: helper },
				capabilities: ["image:v1"],
				sandbox: { report: { engine: "mxc" } } as never,
				output: createOutput(stream, stream, {}),
				guests: { cpus: 2, memoryMiB: 2048, startVm: async () => session(log, guest.fake) },
				keys,
			});
			expect(builder, text).toBeDefined();
			let signal = new AbortController().signal;
			let build = await builder!(signal);
			await withGitHubApi(() => new Response(null, { status: 204 }), () => build!(signal));
			expect(text).toBe("");
			let [file, mode, hex] = readFileSync(published, "utf8").trim().split(" ");
			expect(dirname(dirname(file!))).toBe(keys);
			expect([mode, hex]).toEqual(["600", key.toString("hex")]);
			expect(readdirSync(keys), "its key file goes with the publish").toEqual([]);
			expect(reports).toEqual([expect.objectContaining({ lease: LEASE, setup: { ok: true } })]);
		} finally {
			Object.assign(HOST_FACTS, real);
			await chopin.stop(true);
			server.close();
			rmSync(dir, { recursive: true, force: true });
			rmSync(keys, { recursive: true, force: true });
		}
	},
	30_000,
);
