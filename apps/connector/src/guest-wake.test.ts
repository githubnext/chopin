import { afterEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GuestLauncher } from "./guest-channel";
import {
	coreDumpsOff,
	guestSlotId,
	guestWake,
	mapMemoryRefusal,
	type MemoryKeyFacts,
	privateMemoryFolder,
	swapOff,
	verifyMemoryKeyHost,
} from "./guest-wake";
import { writeOwn } from "./ai-agent";
import { ConnectorError } from "./mcp";
import type { HostSnapshotPaths } from "./snapshot-engine";
import type { RestoreCompatibility, SnapshotGrant, SnapshotGrantResult } from "./snapshot-grant";
import { openEgress, VmRefused, type VmSession } from "./vm-session";

const cleanups: string[] = [];

function listFilesRecursive(dir: string): string[] {
	if (!existsSync(dir)) return [];
	let found: string[] = [];
	for (let entry of readdirSync(dir, { withFileTypes: true })) {
		let full = join(dir, entry.name);
		if (entry.isDirectory()) found.push(...listFilesRecursive(full));
		else found.push(entry.name);
	}
	return found;
}

afterEach(() => {
	while (cleanups.length > 0) {
		rmSync(cleanups.pop()!, { recursive: true, force: true });
	}
});

const DOC = "doc-memory-wake-1";
const BASE_ID = "base-1";
const BASE_CONTENT = `base-${"c".repeat(32)}`;
const DIGEST = "a".repeat(64);
const HELPER_KEY = "b".repeat(16);
const HOST = "account1.blob.core.windows.net";
const RUNNER: RestoreCompatibility = {
	cpuFeatures: "1".repeat(64),
	vmm: "2".repeat(64),
	snapshotFormat: 1,
	firmware: "3".repeat(64),
	toolsDisk: "4".repeat(64),
	devices: "5".repeat(64),
	memoryBytes: 8 * 1024 * 1024 * 1024,
};

function okHelper(_helper: string, req: { op: string }) {
	if (req.op === "status") return Promise.resolve({ ok: true, op: "status", attached: false });
	return Promise.resolve({ ok: true });
}
// Contains '-' and '_' in base64url (0xfb, 0xff) to verify raw 32-byte staging.
const RAW_MEMORY_KEY = Buffer.from([
	0xfb,
	0xff,
	0xfe,
	0x01,
	0x02,
	0x03,
	0x04,
	0x05,
	0x06,
	0x07,
	0x08,
	0x09,
	0x0a,
	0x0b,
	0x0c,
	0x0d,
	0x0e,
	0x0f,
	0x10,
	0x11,
	0x12,
	0x13,
	0x14,
	0x15,
	0x16,
	0x17,
	0x18,
	0x19,
	0x1a,
	0x1b,
	0x1c,
	0x1d,
]);
const MEMORY_KEY_B64URL = RAW_MEMORY_KEY.toString("base64url");
const RAW_WRITE_KEY = Buffer.from([
	0xfe,
	0xfb,
	0x20,
	0x21,
	0x22,
	0x23,
	0x24,
	0x25,
	0x26,
	0x27,
	0x28,
	0x29,
	0x2a,
	0x2b,
	0x2c,
	0x2d,
	0x2e,
	0x2f,
	0x30,
	0x31,
	0x32,
	0x33,
	0x34,
	0x35,
	0x36,
	0x37,
	0x38,
	0x39,
	0x3a,
	0x3b,
	0x3c,
	0x3d,
]);
const WRITE_KEY_B64URL = RAW_WRITE_KEY.toString("base64url");
const MEM_SNAP_READ = `mem-${"d".repeat(32)}`;
const MEM_SNAP_WRITE = `mem-${"e".repeat(32)}`;

function signedRecord(fields: Record<string, unknown>) {
	return {
		v: 1 as const,
		keyId: HELPER_KEY,
		payload: Buffer.from(
			JSON.stringify({ purpose: "record", expiresAt: Date.now() + 300_000, ...fields }),
		).toString("base64url"),
		signature: "A".repeat(86),
	};
}

function makeGrant(overrides: {
	generation?: number;
	memory?: SnapshotGrant["memory"];
	recordExpiresAt?: number;
	chain?: string;
} = {}): SnapshotGrant {
	let generation = overrides.generation ?? 4;
	let chain = overrides.chain ?? "planner-0";
	let expiresAt = overrides.recordExpiresAt ?? Date.now() + 300_000;
	let credential = {
		type: "azure-sas" as const,
		sas: "sas-token-12345678",
		expiresAt: new Date(expiresAt).toISOString(),
	};
	return {
		url: `https://${HOST}/snapshots/repo/${DOC}`,
		host: HOST,
		credential,
		chain,
		generation,
		...(generation > 0 ? { turn: "turn-prev" } : {}),
		...(overrides.memory ? { memory: overrides.memory } : {}),
		record: signedRecord({ document: DOC, generation, digest: DIGEST, helperKeyId: HELPER_KEY }),
		recordExpiresAt: expiresAt,
		base: {
			url: `https://${HOST}/snapshots/repo/_bases/${BASE_ID}`,
			host: HOST,
			credential,
			id: BASE_ID,
			contentId: BASE_CONTENT,
			rawSha256: DIGEST,
			compactSha256: DIGEST,
			record: signedRecord({ baseId: BASE_ID, digest: DIGEST, helperKeyId: HELPER_KEY }),
		},
	};
}

function makeFixture() {
	let root = mkdtempSync(join(tmpdir(), "chopin-guest-wake-"));
	cleanups.push(root);
	let staging = join(root, "staging");
	let images = join(root, "images");
	let baseCache = join(root, "base");
	let slotsDirectory = join(root, "slots");
	let exportsDirectory = join(root, "exports");
	let keysFolder = join(root, "keys");
	let tokenDirectory = join(root, "tokens");
	for (
		let dir of [
			staging,
			images,
			baseCache,
			slotsDirectory,
			exportsDirectory,
			keysFolder,
			tokenDirectory,
		]
	) {
		mkdirSync(dir, { mode: 0o700 });
	}
	writeFileSync(join(tokenDirectory, "planner"), "planner-secret-token-1234", { mode: 0o600 });
	let paths: HostSnapshotPaths = {
		engine: join(root, "atomic"),
		helper: join(root, "helper.sock"),
		images,
		baseCache,
		staging,
		slotsDirectory,
		exportsDirectory,
	};
	let facts: MemoryKeyFacts = {
		lstat: path => {
			if (path === keysFolder) {
				return { uid: 1000, mode: 0o40700, isDirectory: () => true };
			}
			return { uid: 0, mode: 0o40755, isDirectory: () => true };
		},
		realpath: path => path,
		statfs: () => ({ type: 0x01021994 }),
		swaps: () => "Filename\t\t\t\tType\t\tSize\tUsed\tPriority\n",
		corePattern: () => "core\n",
		limits: () =>
			"Limit                     Soft Limit           Hard Limit           Units\nMax core file size        0                    0                    bytes\n",
		uid: 1000,
	};
	return { root, paths, keysFolder, tokenDirectory, facts };
}

function makeFakeLauncher(options: {
	reseeds?: boolean;
	events?: string[];
	helloDelayMs?: number;
	failIdentity?: boolean;
} = {}) {
	let events = options.events ?? [];
	let closed = false;
	let identityCalls: Array<{ chain: string; hostname: string }> = [];
	let puts: Array<{ launch: string; name: string; data: Buffer }> = [];
	let launcher = {
		async hello() {
			events.push("hello");
			if (options.helloDelayMs) {
				await new Promise(resolve => setTimeout(resolve, options.helloDelayMs));
			}
			return { boot: "boot-1", reseeds: options.reseeds ?? true };
		},
		async identity(chain: string, hostname: string) {
			events.push(`identity:${chain}:${hostname}`);
			identityCalls.push({ chain, hostname });
			if (options.failIdentity) throw new Error("identity failed");
			return true;
		},
		async put(launch: string, name: string, data: Uint8Array) {
			events.push(`put:${launch}:${name}`);
			puts.push({ launch, name, data: Buffer.from(data) });
		},
		async remove() {
			return true;
		},
		async start() {
			return {};
		},
		async attach() {
			return {};
		},
		async signal() {},
		async forget() {},
		async list() {
			return [];
		},
		close() {
			closed = true;
		},
	};
	return {
		launcher: launcher as unknown as GuestLauncher,
		identityCalls,
		puts,
		isClosed: () => closed,
	};
}

function makeFakeVmSession(options: {
	restored?: boolean;
	reseeds?: boolean;
	events?: string[];
	helloDelayMs?: number;
	failIdentity?: boolean;
	clockSkewMs?: number;
	stopBusyTimes?: number;
	/** The guest's agent never answers the clock, until the asker gives up. */
	clockHangs?: boolean;
} = {}) {
	let events = options.events ?? [];
	let fakeLauncher = makeFakeLauncher(options);
	let agentCommands: string[] = [];
	let stopCalls = 0;
	let busyLeft = options.stopBusyTimes ?? 0;
	let session: VmSession = {
		slot: 0,
		restored: options.restored ?? false,
		proxy: "http://chopin:proxy-secret-0123456789@10.200.0.1:8080",
		secrets: ["proxy-secret-0123456789"],
		launcher: fakeLauncher.launcher,
		async agent(command: string, _args?: unknown, asked?: { signal?: AbortSignal }) {
			agentCommands.push(command);
			events.push(`agent:${command}`);
			if (command === "guest-get-time" && options.clockHangs) {
				return await new Promise<never>((_, reject) => {
					let signal = asked?.signal;
					if (signal?.aborted) reject(signal.reason);
					signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
				});
			}
			if (command === "guest-get-time") {
				let skewNs = BigInt(options.clockSkewMs ?? 0) * 1_000_000n;
				return BigInt(Date.now()) * 1_000_000n + skewNs;
			}
			return {};
		},
		credentialFile: (launch, name) => `/run/chopin/launches/${launch}/${name}`,
		async connectLauncher() {
			events.push("connectLauncher");
			return fakeLauncher.launcher;
		},
		tools: { node: "/opt/chopin/node/bin/node", atomic: "/opt/chopin/atomic/index.js" },
		async stop() {
			stopCalls++;
			events.push(`stop-vm:${stopCalls}`);
			if (busyLeft > 0) {
				busyLeft--;
				throw new VmRefused("busy", "VM busy");
			}
		},
	};
	return {
		session,
		fakeLauncher,
		agentCommands,
		stopCalls: () => stopCalls,
	};
}

describe("memory key host preflight", () => {
	test("accepts verified tmpfs folder with swap off and core dumps off, and refuses every gap", () => {
		let f = makeFixture();
		expect(verifyMemoryKeyHost(f.keysFolder, f.facts)).toBe(true);
		expect(privateMemoryFolder(f.keysFolder, { ...f.facts, statfs: () => ({ type: 0xef53 }) }))
			.toBe(
				false,
			);
		expect(
			privateMemoryFolder(f.keysFolder, {
				...f.facts,
				lstat: p =>
					p === f.keysFolder
						? { uid: 1000, mode: 0o40755, isDirectory: () => true }
						: { uid: 0, mode: 0o40755, isDirectory: () => true },
			}),
		).toBe(false);
		expect(
			privateMemoryFolder(f.keysFolder, {
				...f.facts,
				lstat: p =>
					p === f.keysFolder
						? { uid: 1000, mode: 0o40700, isDirectory: () => true }
						: { uid: 0, mode: 0o40777, isDirectory: () => true },
			}),
		).toBe(false);
		expect(
			swapOff({
				...f.facts,
				swaps: () => "Filename\tType\tSize\tUsed\tPriority\n/swapfile file 1024 0 -2\n",
			}),
		).toBe(false);
		expect(coreDumpsOff({ ...f.facts, corePattern: () => "|/usr/libexec/apport\n" })).toBe(false);
		expect(
			coreDumpsOff({
				...f.facts,
				limits: () => "Max core file size        0                    unlimited            bytes\n",
			}),
		).toBe(false);
	});
});

describe("guestWake and guestSave", () => {
	test("generation 0 runs identity and credential-free ckpt0 before credentials, fence, and egress", async () => {
		let f = makeFixture();
		let events: string[] = [];
		let vm = makeFakeVmSession({ restored: false, reseeds: true, events });
		let fenceAnswers = 0;
		let saveArgsSeen: string[][] = [];
		let firstCheckpointSeen = 0;

		let wakeSession = await guestWake({
			url: "https://chopin.example",
			machine: "m-token",
			planner: "p-token",
			document: DOC,
			paths: f.paths,
			keysFolder: f.keysFolder,
			connectorBase: f.root,
			tokenDirectory: f.tokenDirectory,
			cpus: 4,
			memoryMiB: 8192,
			signal: new AbortController().signal,
			facts: f.facts,
			sleep: async () => {},
			onFirstCheckpoint: () => {
				firstCheckpointSeen++;
				events.push("onFirstCheckpoint");
			},
			requestGrant: async () => ({ kind: "image", grant: makeGrant({ generation: 0 }) }),
			runEngine: async opts => {
				let verb = opts.args[1];
				events.push(`engine:${verb}`);
				if (verb === "save") {
					saveArgsSeen.push([...opts.args]);
					expect(opts.args).toContain("--head-must-be");
					expect(opts.args).toContain("0");
					expect(opts.args).toContain("--new-chain");
					expect(opts.args).not.toContain("--sleep");
					expect(opts.args).not.toContain("--memory-encryption-key-file");
					opts.captured?.();
					return {
						code: 0,
						value: { saved: true, generation: 1, snapshotId: "snap-1", attestation: { v: 1 } },
					};
				}
				return { code: 0, value: { ok: true } };
			},
			askHelper: async (_helper, req) => {
				events.push(`helper:${req.op}`);
				if (req.op === "status") return { ok: true, op: "status", attached: false };
				return { ok: true };
			},
			startVm: async (_helper, req) => {
				events.push(`startVm:fenced=${req.fenced}:memory=${req.memory}`);
				expect(req.fenced).toBe(true);
				expect(req.memory).toBe(false);
				return vm.session;
			},
			askFence: async () => {
				fenceAnswers++;
				events.push(`fence:${fenceAnswers}`);
				return fenceAnswers === 1
					? { open: false, waiting: "earlier-runner-live", retryAfterMs: 1_000 }
					: { open: true };
			},
			openEgress: async () => {
				events.push("openEgress");
			},
		});

		expect("kind" in wakeSession).toBe(false);
		if ("kind" in wakeSession) throw new Error("unexpected legacy");
		expect(wakeSession.restoredFromMemory).toBe(false);
		expect(wakeSession.ledger.generation).toBe(1);
		expect(firstCheckpointSeen).toBe(1);
		expect(saveArgsSeen).toHaveLength(1);

		let idIdx = events.findIndex(e => e.startsWith("identity:"));
		let saveIdx = events.indexOf("engine:save");
		let putIdx = events.findIndex(e => e.startsWith("put:"));
		let fence2Idx = events.indexOf("fence:2");
		let egressIdx = events.indexOf("openEgress");
		expect(idIdx).toBeGreaterThan(-1);
		expect(saveIdx).toBeGreaterThan(idIdx);
		expect(putIdx).toBeGreaterThan(saveIdx);
		expect(fence2Idx).toBeGreaterThan(putIdx);
		expect(egressIdx).toBeGreaterThan(fence2Idx);
		await wakeSession.stop();
	});

	test("memory restore stages 32-byte key in tmpfs, deletes key and memory dir, never sends runner on refresh, and never calls guest-set-time", async () => {
		let f = makeFixture();
		let events: string[] = [];
		let logs: string[] = [];
		let vm = makeFakeVmSession({ restored: true, reseeds: true, events, clockSkewMs: 2_500 });
		let slot = guestSlotId(DOC);
		let memoryDir = join(f.paths.images, `${slot}.memory`);
		let grantRequests: Array<unknown> = [];
		let stagedKeyBytes: Buffer | undefined;
		let stagedKeyMode: number | undefined;
		let stagedKeyPath: string | undefined;

		let wakeSession = await guestWake({
			url: "https://chopin.example",
			machine: "m-token",
			planner: "p-token",
			document: DOC,
			paths: f.paths,
			keysFolder: f.keysFolder,
			connectorBase: f.root,
			tokenDirectory: f.tokenDirectory,
			cpus: 4,
			memoryMiB: 8192,
			runner: RUNNER,
			refreshAfterFetch: true,
			signal: new AbortController().signal,
			facts: f.facts,
			log: { say: line => logs.push(line), error: line => logs.push(line) },
			requestGrant: async (_u, _m, _p, _d, _s, mem) => {
				grantRequests.push(mem ?? null);
				return {
					kind: "image",
					grant: makeGrant({
						generation: 4,
						memory: mem?.runner
							? {
								resume: "memory",
								key: { version: 1, key: MEMORY_KEY_B64URL, snapshotId: MEM_SNAP_READ },
								writeKey: { version: 2, key: WRITE_KEY_B64URL, snapshotId: MEM_SNAP_WRITE },
							}
							: undefined,
					}),
				};
			},
			runEngine: async opts => {
				if (opts.args[1] === "restore") {
					expect(opts.args).toContain("--attach-disk");
					expect(opts.args).toContain("--memory-into");
					expect(opts.args).toContain(memoryDir);
					expect(opts.args).toContain("--memory-snapshot");
					expect(opts.args).toContain(MEM_SNAP_READ);
					let keyIdx = opts.args.indexOf("--memory-encryption-key-file");
					expect(keyIdx).toBeGreaterThan(-1);
					stagedKeyPath = opts.args[keyIdx + 1]!;
					expect(stagedKeyPath.startsWith(f.keysFolder)).toBe(true);
					stagedKeyBytes = readFileSync(stagedKeyPath);
					stagedKeyMode = lstatSync(stagedKeyPath).mode & 0o777;
					expect(JSON.stringify(opts.args)).not.toContain(MEMORY_KEY_B64URL);
					expect(JSON.stringify(opts.env)).not.toContain(MEMORY_KEY_B64URL);
					// Simulate unpacked files written by Atomic into --memory-into.
					mkdirSync(memoryDir, { mode: 0o700 });
					writeFileSync(join(memoryDir, "memory-ranges"), "bytes");
					return {
						code: 0,
						value: {
							status: "restored",
							chain: "planner-0",
							generation: 4,
							attachedDisk: { resumesFromMemory: true },
							memory: {
								snapshotId: MEM_SNAP_READ,
								keyId: "0123456789abcdef",
								storedBytes: 100,
								files: 3,
							},
						},
					};
				}
				if (opts.args[1] === "detach") {
					return { code: 0, value: { detached: true, alreadyDetached: false } };
				}
				return { code: 0, value: { ok: true } };
			},
			askHelper: okHelper,
			startVm: async (_helper, req) => {
				expect(req.fenced).toBe(true);
				expect(req.memory).toBeUndefined();
				// Unpacked memory folder in images/ must already be deleted before start-vm runs.
				expect(existsSync(memoryDir)).toBe(false);
				return vm.session;
			},
			askFence: async () => ({ open: true }),
			openEgress: async () => {
				events.push("openEgress");
			},
		});

		expect("kind" in wakeSession).toBe(false);
		if ("kind" in wakeSession) throw new Error("unexpected legacy");
		expect(wakeSession.restoredFromMemory).toBe(true);
		expect(wakeSession.reseeds).toBe(true);
		expect(wakeSession.writeKey?.snapshotId).toBe(MEM_SNAP_WRITE);
		expect(grantRequests).toEqual([{ runner: RUNNER }, null]);
		expect(stagedKeyBytes).toEqual(RAW_MEMORY_KEY);
		expect(stagedKeyMode).toBe(0o600);
		expect(stagedKeyPath && existsSync(stagedKeyPath)).toBe(false);
		expect(readdirSync(f.keysFolder)).toEqual([]);
		expect(existsSync(memoryDir)).toBe(false);
		expect(vm.agentCommands).toEqual(["guest-get-time"]);
		expect(vm.agentCommands).not.toContain("guest-set-time");
		expect(logs.some(l => l.includes("clock skew"))).toBe(true);
		expect(logs.join("\n")).not.toContain(MEMORY_KEY_B64URL);
		await wakeSession.stop();
	});

	for (
		let scenario of [
			{
				name: "attach-disk memory-missing refusal",
				mode: "restore-missing" as const,
				expectedRefusal: "not-found",
			},
			{
				name: "structured helperCode other-document refusal",
				mode: "restore-other-doc" as const,
				expectedRefusal: "other-document",
			},
			{
				name: "memory restore engine hangs past restore deadline",
				mode: "restore-engine-timeout" as const,
				expectedRefusal: "restore-timeout",
			},
			{
				name: "start-vm compat-mismatch refusal",
				mode: "start-compat" as const,
				expectedRefusal: "compat-mismatch",
			},
			{
				name: "restore deadline exceeded (hello hangs)",
				mode: "restore-timeout" as const,
				expectedRefusal: "restore-timeout",
			},
			{
				name: "restored guest reports reseeds=false",
				mode: "no-reseed" as const,
				expectedRefusal: "restore-failed",
			},
			{
				name: "restore deadline exceeded (the guest's clock never answers)",
				mode: "clock-hangs" as const,
				expectedRefusal: "restore-timeout",
			},
			{
				name: "fence timeout during memory wake",
				mode: "fence-timeout" as const,
				expectedRefusal: "restore-timeout",
			},
		]
	) {
		test(`memory fallback (${scenario.name}): stops VM, detaches if attached, sends memoryRefused, cold-boots disk once`, async () => {
			let f = makeFixture();
			let slot = guestSlotId(DOC);
			let memoryDir = join(f.paths.images, `${slot}.memory`);
			let memoryRestoreCalls = 0;
			let diskRestoreCalls = 0;
			let diskAttachedInHelper = false;
			let detachCalls = 0;
			let diskFallbackForced = false;
			let startRequests: Array<{ launchId: string; memory?: false; fenced?: boolean }> = [];
			let refusedReports: Array<{ generation: number; code: string }> = [];
			let fenceCalls = 0;
			let egressCalls: Array<{ imageId: string; launchId: string }> = [];
			let vm1 = makeFakeVmSession({
				restored: true,
				reseeds: scenario.mode !== "no-reseed",
				helloDelayMs: scenario.mode === "restore-timeout" ? 200 : 0,
				clockHangs: scenario.mode === "clock-hangs",
			});
			let vm2 = makeFakeVmSession({ restored: false, reseeds: true });
			let launchSeq = 0;
			let callerSignal = AbortSignal.timeout(2_000);

			let wakeSession = await guestWake({
				url: "https://chopin.example",
				machine: "m-token",
				planner: "p-token",
				document: DOC,
				paths: f.paths,
				keysFolder: f.keysFolder,
				connectorBase: f.root,
				tokenDirectory: f.tokenDirectory,
				cpus: 4,
				memoryMiB: 8192,
				runner: RUNNER,
				restoreDeadlineMs: 40,
				fenceTimeoutMs: 30,
				signal: callerSignal,
				facts: f.facts,
				newLaunchId: () => `vm-launch-${++launchSeq}`,
				sleep: async ms => {
					await new Promise(resolve => setTimeout(resolve, Math.min(ms, 10)));
				},
				requestGrant: async (_u, _m, _p, _d, _s, mem) => {
					if (mem?.memoryRefused) {
						refusedReports.push(mem.memoryRefused);
						return {
							kind: "image",
							grant: makeGrant({
								generation: 4,
								memory: {
									resume: "disk",
									reason: { code: "consumed" },
									writeKey: { version: 2, key: WRITE_KEY_B64URL, snapshotId: MEM_SNAP_WRITE },
								},
							}),
						};
					}
					return {
						kind: "image",
						grant: makeGrant({
							generation: 4,
							memory: {
								resume: "memory",
								key: { version: 1, key: MEMORY_KEY_B64URL, snapshotId: MEM_SNAP_READ },
								writeKey: { version: 2, key: WRITE_KEY_B64URL, snapshotId: MEM_SNAP_WRITE },
							},
						}),
					};
				},
				runEngine: async opts => {
					if (opts.args[1] === "restore" && opts.args.includes("--memory-into")) {
						memoryRestoreCalls++;
						mkdirSync(memoryDir, { recursive: true, mode: 0o700 });
						writeFileSync(join(memoryDir, "memory-ranges"), "temp");
						if (scenario.mode === "restore-engine-timeout") {
							await new Promise<void>((_, reject) => {
								if (opts.signal.aborted) reject(opts.signal.reason);
								opts.signal.addEventListener("abort", () => reject(opts.signal.reason), {
									once: true,
								});
							});
						}
						if (scenario.mode === "restore-missing") {
							return { code: 1, value: { error: { code: "memory-missing", message: "gone" } } };
						}
						if (scenario.mode === "restore-other-doc") {
							return {
								code: 1,
								value: {
									error: {
										code: "io",
										helperCode: "other-document",
										message: "Memory image belongs to another document.",
									},
								},
							};
						}
						diskAttachedInHelper = true;
						return {
							code: 0,
							value: {
								status: "restored",
								chain: "planner-0",
								generation: 4,
								attachedDisk: { resumesFromMemory: true },
								memory: {
									snapshotId: MEM_SNAP_READ,
									keyId: "0123456789abcdef",
									storedBytes: 100,
									files: 3,
								},
							},
						};
					}
					if (opts.args[1] === "restore") {
						diskRestoreCalls++;
						// Helper enforces attached state: a second attach-disk without detach fails with attached.
						if (diskAttachedInHelper) {
							return {
								code: 1,
								value: {
									error: { code: "busy", helperCode: "attached", message: "already attached" },
								},
							};
						}
						diskFallbackForced = opts.args.includes("--force");
						diskAttachedInHelper = true;
						return {
							code: 0,
							value: {
								status: "restored",
								chain: "planner-0",
								generation: 4,
								attachedDisk: { resumesFromMemory: false },
							},
						};
					}
					if (opts.args[1] === "detach") {
						expect(opts.args).toEqual([
							"host",
							"detach",
							"--image",
							join(f.paths.images, `${slot}.img`),
							"--json",
						]);
						expect(existsSync(opts.cwd)).toBe(true);
						detachCalls++;
						let alreadyDetached = !diskAttachedInHelper;
						diskAttachedInHelper = false;
						return { code: 0, value: { detached: true, alreadyDetached } };
					}
					return { code: 0, value: { ok: true } };
				},
				askHelper: async (_helper, req) => {
					if (req.op === "status") return { ok: true, op: "status", attached: false };
					if (req.op === "detach") {
						throw new Error("unexpected direct helper detach for engine-attached disk");
					}
					return { ok: true };
				},
				startVm: async (_helper, req) => {
					startRequests.push({ launchId: req.launchId, memory: req.memory, fenced: req.fenced });
					if (req.memory !== false) {
						if (scenario.mode === "start-compat") {
							throw new VmRefused("compat-mismatch", "different VMM");
						}
						return vm1.session;
					}
					return vm2.session;
				},
				askFence: async () => {
					fenceCalls++;
					if (scenario.mode === "fence-timeout" && fenceCalls === 1) {
						return { open: false, waiting: "earlier-runner-live", retryAfterMs: 60_000 };
					}
					return { open: true };
				},
				openEgress: async (_helper, imageId, launchId) => {
					egressCalls.push({ imageId, launchId });
				},
			});

			expect("kind" in wakeSession).toBe(false);
			if ("kind" in wakeSession) throw new Error("unexpected legacy");
			expect(wakeSession.restoredFromMemory).toBe(false);
			expect(wakeSession.diskReason).toEqual({ code: "consumed" });
			expect(memoryRestoreCalls).toBe(1);
			expect(diskRestoreCalls).toBe(1);
			expect(refusedReports).toEqual([{ generation: 4, code: scenario.expectedRefusal }]);
			expect(egressCalls).toEqual([{ imageId: slot, launchId: startRequests.at(-1)!.launchId }]);
			expect(existsSync(memoryDir)).toBe(false);
			expect(readdirSync(f.keysFolder)).toEqual([]);
			if (
				scenario.mode === "start-compat" || scenario.mode === "restore-timeout"
				|| scenario.mode === "no-reseed" || scenario.mode === "fence-timeout"
			) {
				expect(detachCalls).toBe(1);
				expect(diskFallbackForced).toBe(true);
			}
			if (
				scenario.mode === "restore-timeout" || scenario.mode === "no-reseed"
				|| scenario.mode === "fence-timeout"
			) {
				expect(vm1.stopCalls()).toBe(1);
				expect(startRequests.length).toBe(2);
				expect(startRequests[0]!.launchId).not.toBe(startRequests[1]!.launchId);
				expect(startRequests[1]!.memory).toBe(false);
			}
			await wakeSession.stop();
		});
	}

	test("stale memoryRefused (409 snapshot-generation-stale) restarts wake without runner and never attempts memory twice", async () => {
		let f = makeFixture();
		let calls: Array<{ runner?: boolean; memoryRefused?: unknown }> = [];
		let memoryRestoreCalls = 0;
		let vm = makeFakeVmSession({ restored: false, reseeds: true });

		let wakeSession = await guestWake({
			url: "https://chopin.example",
			machine: "m-token",
			planner: "p-token",
			document: DOC,
			paths: f.paths,
			keysFolder: f.keysFolder,
			connectorBase: f.root,
			tokenDirectory: f.tokenDirectory,
			cpus: 4,
			memoryMiB: 8192,
			runner: RUNNER,
			signal: new AbortController().signal,
			facts: f.facts,
			requestGrant: async (_u, _m, _p, _d, _s, mem): Promise<SnapshotGrantResult> => {
				calls.push({
					runner: Boolean(mem?.runner),
					...(mem?.memoryRefused ? { memoryRefused: mem.memoryRefused } : {}),
				});
				if (calls.length === 1) {
					return {
						kind: "image",
						grant: makeGrant({
							generation: 4,
							memory: {
								resume: "memory",
								key: { version: 1, key: MEMORY_KEY_B64URL, snapshotId: MEM_SNAP_READ },
							},
						}),
					};
				}
				if (calls.length === 2) {
					throw new ConnectorError("snapshot-generation-stale", "stale", 409);
				}
				// Even if a misbehaving server returned a memory grant on restart, memory must not be attempted twice.
				return {
					kind: "image",
					grant: makeGrant({
						generation: 5,
						memory: {
							resume: "memory",
							key: { version: 2, key: MEMORY_KEY_B64URL, snapshotId: MEM_SNAP_READ },
						},
					}),
				};
			},
			runEngine: async opts => {
				if (opts.args[1] === "restore" && opts.args.includes("--memory-into")) {
					memoryRestoreCalls++;
					return { code: 1, value: { error: { code: "memory-missing" } } };
				}
				if (opts.args[1] === "restore") {
					return {
						code: 0,
						value: {
							status: "restored",
							chain: "planner-0",
							generation: 5,
							attachedDisk: { resumesFromMemory: false },
						},
					};
				}
				if (opts.args[1] === "detach") {
					return { code: 0, value: { detached: true, alreadyDetached: false } };
				}
				return { code: 0, value: { ok: true } };
			},
			askHelper: okHelper,
			startVm: async () => vm.session,
			askFence: async () => ({ open: true }),
			openEgress: async () => {},
		});

		expect("kind" in wakeSession).toBe(false);
		if ("kind" in wakeSession) throw new Error("unexpected legacy");
		expect(wakeSession.ledger.generation).toBe(5);
		expect(wakeSession.restoredFromMemory).toBe(false);
		expect(memoryRestoreCalls).toBe(1);
		expect(calls).toEqual([
			{ runner: true },
			{ runner: true, memoryRefused: { generation: 4, code: "not-found" } },
			{ runner: false },
		]);
		await wakeSession.stop();
	});

	test("any wake failure after startVm stops the VM, opens no egress, and cleans staging files", async () => {
		for (let failAt of ["identity", "mirror", "fence", "egress"] as const) {
			let f = makeFixture();
			let vm = makeFakeVmSession({
				restored: false,
				reseeds: true,
				failIdentity: failAt === "identity",
			});
			let egressCalls = 0;

			await expect(
				guestWake({
					url: "https://chopin.example",
					machine: "m-token",
					planner: "p-token",
					document: DOC,
					paths: f.paths,
					keysFolder: f.keysFolder,
					connectorBase: f.root,
					tokenDirectory: f.tokenDirectory,
					cpus: 4,
					memoryMiB: 8192,
					fenceTimeoutMs: 25,
					signal: new AbortController().signal,
					facts: f.facts,
					requestGrant: async () => ({
						kind: "image",
						grant: makeGrant({ generation: failAt === "identity" ? 0 : 2 }),
					}),
					runEngine: async opts =>
						opts.args[1] === "restore"
							? {
								code: 0,
								value: {
									status: "restored",
									chain: "planner-0",
									generation: 2,
									attachedDisk: { resumesFromMemory: false },
								},
							}
							: opts.args[1] === "detach"
							? { code: 0, value: { detached: true, alreadyDetached: false } }
							: { code: 0, value: { ok: true } },
					askHelper: okHelper,
					startVm: async () => vm.session,
					mirror: failAt === "mirror"
						? async () => {
							throw new Error("mirror failed");
						}
						: undefined,
					askFence: async () =>
						failAt === "fence"
							? { open: false, waiting: "earlier-runner-live", retryAfterMs: 60_000 }
							: { open: true },
					openEgress: async () => {
						egressCalls++;
						if (failAt === "egress") throw new VmRefused("helper-unreachable", "down");
					},
				}),
			).rejects.toThrow();

			expect(vm.stopCalls()).toBe(1);
			expect(egressCalls).toBe(failAt === "egress" ? 1 : 0);
			let slot = guestSlotId(DOC);
			let stagingSlot = join(f.paths.staging, slot);
			expect(listFilesRecursive(stagingSlot)).toEqual([]);
		}
	});

	test("turn-end saves never use --sleep, sleep saves use writeKey only when reseeds=true, and save-too-large stops VM without releasing", async () => {
		let f = makeFixture();
		let vm = makeFakeVmSession({ restored: false, reseeds: true, stopBusyTimes: 2 });
		let slot = guestSlotId(DOC);
		let diskPath = join(f.paths.images, `${slot}.img`);
		writeFileSync(diskPath, "kept-disk-bytes");
		let tooLargeEvents: Array<{ reason: string; detail: string }> = [];
		let saveMode: "turn" | "sleep-ok" | "sleep-too-large" = "turn";
		let stagedWriteKey: Buffer | undefined;

		let wakeSession = await guestWake({
			url: "https://chopin.example",
			machine: "m-token",
			planner: "p-token",
			document: DOC,
			paths: f.paths,
			keysFolder: f.keysFolder,
			connectorBase: f.root,
			tokenDirectory: f.tokenDirectory,
			cpus: 4,
			memoryMiB: 8192,
			runner: RUNNER,
			signal: new AbortController().signal,
			facts: f.facts,
			sleep: async () => {},
			onSaveTooLarge: info => tooLargeEvents.push(info),
			requestGrant: async () => ({
				kind: "image",
				grant: makeGrant({
					generation: 4,
					memory: {
						resume: "disk",
						reason: { code: "no-memory" },
						writeKey: { version: 3, key: WRITE_KEY_B64URL, snapshotId: MEM_SNAP_WRITE },
					},
				}),
			}),
			runEngine: async opts => {
				if (opts.args[1] === "restore") {
					return {
						code: 0,
						value: {
							status: "restored",
							chain: "planner-0",
							generation: 4,
							attachedDisk: { resumesFromMemory: false },
						},
					};
				}
				if (opts.args[1] === "save") {
					let scanIdx = opts.args.indexOf("--scan-secrets-file");
					let scan = JSON.parse(readFileSync(opts.args[scanIdx + 1]!, "utf8")) as {
						values: string[];
					};
					expect(scan.values).toContain("proxy-secret-0123456789");
					opts.captured?.();
					if (saveMode === "turn") {
						expect(opts.args).not.toContain("--sleep");
						expect(opts.args).not.toContain("--memory-encryption-key-file");
						return {
							code: 0,
							value: { saved: true, generation: 5, snapshotId: "snap-5", attestation: { v: 1 } },
						};
					}
					expect(opts.args).toContain("--sleep");
					expect(opts.args).toContain("--memory-snapshot");
					expect(opts.args).toContain(MEM_SNAP_WRITE);
					let keyIdx = opts.args.indexOf("--memory-encryption-key-file");
					stagedWriteKey = readFileSync(opts.args[keyIdx + 1]!);
					if (saveMode === "sleep-too-large") {
						return {
							code: 1,
							value: {
								error: {
									code: "io",
									helperCode: "save-too-large",
									message: "The sleep checkpoint would take more than 280 s.",
								},
							},
						};
					}
					return {
						code: 0,
						value: {
							saved: true,
							generation: 6,
							snapshotId: "snap-6",
							attestation: { v: 1, terminal: true },
							memory: {
								snapshotId: MEM_SNAP_WRITE,
								keyId: "fedcba9876543210",
								storedBytes: 500_000,
								files: 3,
							},
						},
					};
				}
				return { code: 0, value: { ok: true } };
			},
			askHelper: okHelper,
			startVm: async () => vm.session,
			askFence: async () => ({ open: true }),
			openEgress: async () => {},
		});

		expect("kind" in wakeSession).toBe(false);
		if ("kind" in wakeSession) throw new Error("unexpected legacy");

		// Rejects short secrets (< 8 bytes).
		expect(
			await wakeSession.save({
				session: "s1",
				turn: "t-short",
				kind: "turn",
				secrets: ["short"],
			}),
		).toEqual({ saved: false, reason: "save-failed" });

		// Turn-end save: disk-only, no memory metadata.
		let turnResult = await wakeSession.save({
			session: "s1",
			turn: "t1",
			kind: "turn",
			sleep: false,
			secrets: ["planner-secret-token-1234"],
		});
		expect(turnResult).toEqual({
			saved: true,
			generation: 5,
			snapshot: "snap-5",
			attestation: { v: 1 },
		});

		// Sleep save hitting save-too-large: stops VM (retrying busy), keeps disk, returns saved:false.
		saveMode = "sleep-too-large";
		let tooLarge = await wakeSession.save({
			session: "s1",
			turn: "t2",
			kind: "turn",
			sleep: true,
		});
		expect(tooLarge).toEqual({ saved: false, reason: "save-too-large" });
		expect(wakeSession.metrics.saveTooLargeCount).toBe(1);
		expect(tooLargeEvents).toHaveLength(1);
		expect(vm.stopCalls()).toBe(3); // 2 busy + 1 confirmed
		expect(readFileSync(diskPath, "utf8")).toBe("kept-disk-bytes");
		expect(readdirSync(f.keysFolder)).toEqual([]);

		// Sleep save succeeding: exact raw writeKey staged and deleted, memory metadata returned.
		saveMode = "sleep-ok";
		let sleepResult = await wakeSession.save({
			session: "s1",
			turn: "t3",
			kind: "turn",
			sleep: true,
		});
		expect(stagedWriteKey).toEqual(RAW_WRITE_KEY);
		expect(readdirSync(f.keysFolder)).toEqual([]);
		expect(sleepResult).toEqual({
			saved: true,
			generation: 6,
			snapshot: "snap-6",
			attestation: { v: 1, terminal: true },
			memory: {
				reseeds: true,
				keyVersion: 3,
				snapshotId: MEM_SNAP_WRITE,
				keyId: "fedcba9876543210",
			},
		});
	});

	test("a guest with reseeds=false saves disk-only at sleep with no --sleep or memory metadata", async () => {
		let f = makeFixture();
		let vm = makeFakeVmSession({ restored: false, reseeds: false });
		let sawSleepFlag = false;

		let wakeSession = await guestWake({
			url: "https://chopin.example",
			machine: "m-token",
			planner: "p-token",
			document: DOC,
			paths: f.paths,
			keysFolder: f.keysFolder,
			connectorBase: f.root,
			tokenDirectory: f.tokenDirectory,
			cpus: 4,
			memoryMiB: 8192,
			runner: RUNNER,
			signal: new AbortController().signal,
			facts: f.facts,
			requestGrant: async () => ({
				kind: "image",
				grant: makeGrant({
					generation: 2,
					memory: {
						resume: "disk",
						reason: { code: "no-memory" },
						writeKey: { version: 1, key: WRITE_KEY_B64URL, snapshotId: MEM_SNAP_WRITE },
					},
				}),
			}),
			runEngine: async opts => {
				if (opts.args[1] === "restore") {
					return {
						code: 0,
						value: {
							status: "restored",
							chain: "planner-0",
							generation: 2,
							attachedDisk: { resumesFromMemory: false },
						},
					};
				}
				if (opts.args[1] === "save") {
					sawSleepFlag = opts.args.includes("--sleep");
					return {
						code: 0,
						value: { saved: true, generation: 3, snapshotId: "snap-3", attestation: { v: 1 } },
					};
				}
				return { code: 0, value: { ok: true } };
			},
			askHelper: okHelper,
			startVm: async () => vm.session,
			askFence: async () => ({ open: true }),
			openEgress: async () => {},
		});

		expect("kind" in wakeSession).toBe(false);
		if ("kind" in wakeSession) throw new Error("unexpected legacy");
		expect(wakeSession.reseeds).toBe(false);
		let res = await wakeSession.save({ session: "s1", turn: "t1", kind: "turn", sleep: true });
		expect(sawSleepFlag).toBe(false);
		expect(res).toEqual({
			saved: true,
			generation: 3,
			snapshot: "snap-3",
			attestation: { v: 1 },
		});
		expect(vm.stopCalls()).toBe(1);
	});

	test("disk-only restore handles head-advanced alias skip", async () => {
		let f = makeFixture();
		let slot = guestSlotId(DOC);
		let imagePath = join(f.paths.images, `${slot}.img`);
		let vm = makeFakeVmSession({ restored: false, reseeds: true });
		let restoreAttempt = 0;
		let finishedGen: number | undefined;
		let helperAttached = false;
		let detachCalls = 0;

		let wakeSession = await guestWake({
			url: "https://chopin.example",
			machine: "m-token",
			planner: "p-token",
			document: DOC,
			paths: f.paths,
			keysFolder: f.keysFolder,
			connectorBase: f.root,
			tokenDirectory: f.tokenDirectory,
			cpus: 4,
			memoryMiB: 8192,
			signal: new AbortController().signal,
			facts: f.facts,
			alias: {
				begin: async () => ({ fromGeneration: 4, generation: 6 }),
				finish: async gen => {
					finishedGen = gen;
				},
			},
			requestGrant: async () => ({ kind: "image", grant: makeGrant({ generation: 4 }) }),
			runEngine: async opts => {
				if (opts.args[1] === "restore") {
					restoreAttempt++;
					if (restoreAttempt === 1) {
						return {
							code: 1,
							value: {
								error: { code: "chain-conflict", conflict: "head-advanced", headGeneration: 5 },
							},
						};
					}
					expect(opts.args).toContain("--skip-unacknowledged");
					expect(opts.args).toContain("5");
					writeFileSync(imagePath, "alias-restored-image");
					helperAttached = true;
					return {
						code: 0,
						value: {
							status: "restored",
							chain: "planner-0",
							generation: 6,
							skippedUnacknowledged: 5,
							attachedDisk: { resumesFromMemory: false },
						},
					};
				}
				if (opts.args[1] === "detach") {
					expect(existsSync(opts.cwd)).toBe(true);
					detachCalls++;
					let alreadyDetached = !helperAttached;
					helperAttached = false;
					return { code: 0, value: { detached: true, alreadyDetached } };
				}
				return { code: 0, value: { ok: true } };
			},
			askHelper: async (_helper, req) => {
				if (req.op === "status") return { ok: true, op: "status", attached: false };
				if (req.op === "detach") {
					throw new Error("unexpected direct helper detach for engine-attached disk");
				}
				return { ok: true };
			},
			startVm: async () => vm.session,
			askFence: async () => ({ open: true }),
			openEgress: async () => {},
		});

		expect("kind" in wakeSession).toBe(false);
		if ("kind" in wakeSession) throw new Error("unexpected legacy");
		expect(finishedGen).toBe(6);
		expect(wakeSession.ledger.generation).toBe(6);
		expect(wakeSession.wake).toEqual({
			restored: "generation",
			generation: 6,
			turn: "turn-prev",
			skippedUnacknowledged: { generation: 5 },
		});
		await wakeSession.stop();
		expect(detachCalls).toBe(1);
		expect(helperAttached).toBe(false);
		expect(existsSync(imagePath)).toBe(false);

		// If alias.finish() rejects after the alias restore attached the disk, outer cleanup detaches it.
		let f2 = makeFixture();
		let imagePath2 = join(f2.paths.images, `${slot}.img`);
		let vm2 = makeFakeVmSession({ restored: false, reseeds: true });
		let attempt2 = 0;
		let attached2 = false;
		let detach2 = 0;
		await expect(
			guestWake({
				url: "https://chopin.example",
				machine: "m-token",
				planner: "p-token",
				document: DOC,
				paths: f2.paths,
				keysFolder: f2.keysFolder,
				connectorBase: f2.root,
				tokenDirectory: f2.tokenDirectory,
				cpus: 4,
				memoryMiB: 8192,
				signal: new AbortController().signal,
				facts: f2.facts,
				alias: {
					begin: async () => ({ fromGeneration: 4, generation: 6 }),
					finish: async () => {
						throw new Error("alias finish network failure");
					},
				},
				requestGrant: async () => ({ kind: "image", grant: makeGrant({ generation: 4 }) }),
				runEngine: async opts => {
					if (opts.args[1] === "restore") {
						attempt2++;
						if (attempt2 === 1) {
							return {
								code: 1,
								value: {
									error: { code: "chain-conflict", conflict: "head-advanced", headGeneration: 5 },
								},
							};
						}
						writeFileSync(imagePath2, "alias-restored-image-2");
						attached2 = true;
						return {
							code: 0,
							value: {
								status: "restored",
								chain: "planner-0",
								generation: 6,
								skippedUnacknowledged: 5,
								attachedDisk: { resumesFromMemory: false },
							},
						};
					}
					if (opts.args[1] === "detach") {
						expect(existsSync(opts.cwd)).toBe(true);
						detach2++;
						let alreadyDetached = !attached2;
						attached2 = false;
						return { code: 0, value: { detached: true, alreadyDetached } };
					}
					return { code: 0, value: { ok: true } };
				},
				askHelper: async (_helper, req) => {
					if (req.op === "status") return { ok: true, op: "status", attached: false };
					if (req.op === "detach") {
						throw new Error("unexpected direct helper detach for engine-attached disk");
					}
					return { ok: true };
				},
				startVm: async () => vm2.session,
				askFence: async () => ({ open: true }),
				openEgress: async () => {},
			}),
		).rejects.toThrow("alias finish network failure");
		expect(detach2).toBe(1);
		expect(attached2).toBe(false);
		expect(existsSync(imagePath2)).toBe(false);
		expect(existsSync(join(f2.paths.staging, `${slot}.owner`))).toBe(false);
	});

	test("mapMemoryRefusal branches on structured codes only and never parses message strings", () => {
		expect(mapMemoryRefusal(new VmRefused("config-mismatch", "x"), "start")).toBe(
			"config-mismatch",
		);
		expect(mapMemoryRefusal(new VmRefused("timeout", "x"), "start")).toBe("restore-timeout");
		expect(mapMemoryRefusal(new ConnectorError("planner-fence-timeout", "x"), "fence")).toBe(
			"restore-timeout",
		);
		expect(mapMemoryRefusal({ error: { code: "memory-missing" } }, "restore")).toBe("not-found");
		expect(mapMemoryRefusal({ error: { code: "corrupt" } }, "restore")).toBe("digest-mismatch");
		expect(mapMemoryRefusal({ error: { code: "unreachable" } }, "restore")).toBe("fetch-failed");
		expect(
			mapMemoryRefusal(
				{ error: { code: "io", helperCode: "already-restored", message: "already used" } },
				"restore",
			),
		).toBe("already-restored");
		// Unstructured message text without helperCode falls back to apply-failed, never regex-matched.
		expect(
			mapMemoryRefusal(
				{ error: { code: "io", message: 'Mount helper "attach-disk" failed (already-restored).' } },
				"restore",
			),
		).toBe("apply-failed");
	});

	test("memory key preflight failure (swap on) writes no key file, sends state-unavailable fallback, and cold-boots disk", async () => {
		let f = makeFixture();
		let vm = makeFakeVmSession({ restored: false, reseeds: true });
		let refused: Array<{ generation: number; code: string }> = [];
		let memoryRestoreCalled = false;

		let wakeSession = await guestWake({
			url: "https://chopin.example",
			machine: "m-token",
			planner: "p-token",
			document: DOC,
			paths: f.paths,
			keysFolder: f.keysFolder,
			connectorBase: f.root,
			tokenDirectory: f.tokenDirectory,
			cpus: 4,
			memoryMiB: 8192,
			runner: RUNNER,
			signal: new AbortController().signal,
			facts: {
				...f.facts,
				swaps: () => "Filename\tType\tSize\tUsed\tPriority\n/swapfile file 1024 0 -2\n",
			},
			requestGrant: async (_u, _m, _p, _d, _s, mem) => {
				if (mem?.memoryRefused) {
					refused.push(mem.memoryRefused);
					return {
						kind: "image",
						grant: makeGrant({
							generation: 4,
							memory: { resume: "disk", reason: { code: "consumed" } },
						}),
					};
				}
				return {
					kind: "image",
					grant: makeGrant({
						generation: 4,
						memory: {
							resume: "memory",
							key: { version: 1, key: MEMORY_KEY_B64URL, snapshotId: MEM_SNAP_READ },
						},
					}),
				};
			},
			runEngine: async opts => {
				if (opts.args.includes("--memory-into")) memoryRestoreCalled = true;
				if (opts.args[1] === "restore") {
					return {
						code: 0,
						value: {
							status: "restored",
							chain: "planner-0",
							generation: 4,
							attachedDisk: { resumesFromMemory: false },
						},
					};
				}
				if (opts.args[1] === "detach") {
					return { code: 0, value: { detached: true, alreadyDetached: false } };
				}
				return { code: 0, value: { ok: true } };
			},
			askHelper: okHelper,
			startVm: async () => vm.session,
			askFence: async () => ({ open: true }),
			openEgress: async () => {},
		});

		expect("kind" in wakeSession).toBe(false);
		if ("kind" in wakeSession) throw new Error("unexpected legacy");
		expect(memoryRestoreCalled).toBe(false);
		expect(refused).toEqual([{ generation: 4, code: "state-unavailable" }]);
		expect(readdirSync(f.keysFolder)).toEqual([]);
		expect(wakeSession.restoredFromMemory).toBe(false);
		await wakeSession.stop();
	});

	test("memoryRefused returning a different generation refuses with snapshot-conflict", async () => {
		let f = makeFixture();
		await expect(
			guestWake({
				url: "https://chopin.example",
				machine: "m-token",
				planner: "p-token",
				document: DOC,
				paths: f.paths,
				keysFolder: f.keysFolder,
				connectorBase: f.root,
				tokenDirectory: f.tokenDirectory,
				cpus: 4,
				memoryMiB: 8192,
				runner: RUNNER,
				signal: new AbortController().signal,
				facts: f.facts,
				requestGrant: async (_u, _m, _p, _d, _s, mem) => ({
					kind: "image",
					grant: makeGrant({
						generation: mem?.memoryRefused ? 5 : 4,
						memory: mem?.memoryRefused
							? { resume: "disk", reason: { code: "consumed" } }
							: {
								resume: "memory",
								key: { version: 1, key: MEMORY_KEY_B64URL, snapshotId: MEM_SNAP_READ },
							},
					}),
				}),
				runEngine: async opts =>
					opts.args[1] === "restore"
						? { code: 1, value: { error: { code: "memory-missing" } } }
						: { code: 0, value: { ok: true } },
				askHelper: okHelper,
				startVm: async () => {
					throw new Error("should not start VM");
				},
				askFence: async () => ({ open: true }),
				openEgress: async () => {},
			}),
		).rejects.toMatchObject({ code: "snapshot-conflict" });
	});

	test("sleep save refuses mismatched reported memory snapshotId and stops the VM", async () => {
		let f = makeFixture();
		let vm = makeFakeVmSession({ restored: false, reseeds: true });

		let wakeSession = await guestWake({
			url: "https://chopin.example",
			machine: "m-token",
			planner: "p-token",
			document: DOC,
			paths: f.paths,
			keysFolder: f.keysFolder,
			connectorBase: f.root,
			tokenDirectory: f.tokenDirectory,
			cpus: 4,
			memoryMiB: 8192,
			runner: RUNNER,
			signal: new AbortController().signal,
			facts: f.facts,
			requestGrant: async () => ({
				kind: "image",
				grant: makeGrant({
					generation: 4,
					memory: {
						resume: "disk",
						reason: { code: "no-memory" },
						writeKey: { version: 2, key: WRITE_KEY_B64URL, snapshotId: MEM_SNAP_WRITE },
					},
				}),
			}),
			runEngine: async opts => {
				if (opts.args[1] === "restore") {
					return {
						code: 0,
						value: {
							status: "restored",
							chain: "planner-0",
							generation: 4,
							attachedDisk: { resumesFromMemory: false },
						},
					};
				}
				if (opts.args[1] === "save") {
					return {
						code: 0,
						value: {
							saved: true,
							generation: 5,
							snapshotId: "snap-5",
							attestation: { v: 1, terminal: true },
							memory: {
								snapshotId: `mem-${"0".repeat(32)}`,
								keyId: "fedcba9876543210",
								storedBytes: 10,
								files: 3,
							},
						},
					};
				}
				return { code: 0, value: { ok: true } };
			},
			askHelper: okHelper,
			startVm: async () => vm.session,
			askFence: async () => ({ open: true }),
			openEgress: async () => {},
		});

		expect("kind" in wakeSession).toBe(false);
		if ("kind" in wakeSession) throw new Error("unexpected legacy");
		let saved = await wakeSession.save({ session: "s1", turn: "t1", kind: "turn", sleep: true });
		expect(saved).toEqual({ saved: false, reason: "save-failed" });
		expect(vm.stopCalls()).toBe(1);
	});

	test("spawn translates paths with guestLaunchPlan, passes the VM proxy, and stops the VM on lost-guest error", async () => {
		let f = makeFixture();
		let startedArgs: Array<{ launch: string; env: Record<string, string>; cwd: string }> = [];
		let fakeLauncher = makeFakeLauncher({ reseeds: true });
		let realConnectCount = 0;
		let stopCalls = 0;
		let session: VmSession = {
			slot: 0,
			restored: false,
			proxy: "http://chopin:proxy-secret-0123456789@10.200.0.1:8080",
			secrets: ["proxy-secret-0123456789"],
			launcher: fakeLauncher.launcher,
			credentialFile: (launch, name) => `/run/chopin/launches/${launch}/${name}`,
			async connectLauncher() {
				realConnectCount++;
				if (realConnectCount === 1) return fakeLauncher.launcher;
				return {
					...fakeLauncher.launcher,
					async start(
						launch: string,
						proc: { argv: string[]; env: Record<string, string>; cwd: string },
					) {
						startedArgs.push({ launch, env: proc.env, cwd: proc.cwd });
						throw new Error("guest channel broke");
					},
					async forget() {
						throw new Error("guest channel broke");
					},
					close() {},
				} as unknown as GuestLauncher;
			},
			tools: { node: "/opt/chopin/node/bin/node", atomic: "/opt/chopin/atomic/index.js" },
			async stop() {
				stopCalls++;
			},
		};

		let wakeSession = await guestWake({
			url: "https://chopin.example",
			machine: "m-token",
			planner: "p-token",
			document: DOC,
			paths: f.paths,
			keysFolder: f.keysFolder,
			connectorBase: f.root,
			tokenDirectory: f.tokenDirectory,
			cpus: 4,
			memoryMiB: 8192,
			signal: new AbortController().signal,
			facts: f.facts,
			requestGrant: async () => ({ kind: "image", grant: makeGrant({ generation: 2 }) }),
			runEngine: async opts =>
				opts.args[1] === "restore"
					? {
						code: 0,
						value: {
							status: "restored",
							chain: "planner-0",
							generation: 2,
							attachedDisk: { resumesFromMemory: false },
						},
					}
					: { code: 0, value: { ok: true } },
			askHelper: okHelper,
			startVm: async () => session,
			askFence: async () => ({ open: true }),
			openEgress: async () => {},
		});

		expect("kind" in wakeSession).toBe(false);
		if ("kind" in wakeSession) throw new Error("unexpected legacy");
		let child = wakeSession.spawn({
			kind: "planner",
			command: ["/opt/chopin/node/bin/node", "run.js"],
			cwd: "/work/repo",
			env: {
				CHOPIN_PLANNER_TOKEN_FILE: join(f.tokenDirectory, "planner"),
			},
			stdin: "ignore",
			own: [f.tokenDirectory],
		});
		await new Promise<void>(resolve => child.once("close", () => resolve()));
		// Give background VM stop microtask a turn to fire.
		await new Promise(resolve => setTimeout(resolve, 20));
		expect(startedArgs).toHaveLength(1);
		expect(startedArgs[0]!.env.HTTPS_PROXY).toBe(session.proxy);
		expect(startedArgs[0]!.env.NODE_USE_ENV_PROXY).toBe("1");
		expect(startedArgs[0]!.env.CHOPIN_PLANNER_TOKEN_FILE).toBe(
			`/run/chopin/launches/${guestSlotId(DOC)}/planner`,
		);
		expect(stopCalls).toBe(1);
	});

	test("credential mirror failure while awaiting fence aborts wake, stops VM, and never opens egress", async () => {
		let f = makeFixture();
		let vm = makeFakeVmSession({ restored: false, reseeds: true });
		let egressCalls = 0;
		let triggerMirrorFail: ((error: Error) => void) | undefined;
		let mirrorFailure = new Error("credential folder became unreadable");

		await expect(
			guestWake({
				url: "https://chopin.example",
				machine: "m-token",
				planner: "p-token",
				document: DOC,
				paths: f.paths,
				keysFolder: f.keysFolder,
				connectorBase: f.root,
				tokenDirectory: f.tokenDirectory,
				cpus: 4,
				memoryMiB: 8192,
				signal: new AbortController().signal,
				facts: f.facts,
				requestGrant: async () => ({ kind: "image", grant: makeGrant({ generation: 2 }) }),
				runEngine: async opts =>
					opts.args[1] === "restore"
						? {
							code: 0,
							value: {
								status: "restored",
								chain: "planner-0",
								generation: 2,
								attachedDisk: { resumesFromMemory: false },
							},
						}
						: opts.args[1] === "detach"
						? { code: 0, value: { detached: true, alreadyDetached: false } }
						: { code: 0, value: { ok: true } },
				askHelper: okHelper,
				startVm: async () => vm.session,
				mirror: async opts => {
					triggerMirrorFail = opts.failed;
					return { stop: async () => {} };
				},
				askFence: async signal => {
					// Mirror fails while the fence request is in flight.
					triggerMirrorFail?.(mirrorFailure);
					await new Promise(resolve => setTimeout(resolve, 10));
					signal.throwIfAborted();
					return { open: true };
				},
				openEgress: async () => {
					egressCalls++;
				},
			}),
		).rejects.toThrow("credential folder became unreadable");

		expect(egressCalls).toBe(0);
		expect(vm.stopCalls()).toBe(1);
	});

	test("persistent closed fence keeps both memory wake and disk fallback closed, stops both VMs, and throws planner-fence-timeout", async () => {
		let f = makeFixture();
		let vm1 = makeFakeVmSession({ restored: true, reseeds: true });
		let vm2 = makeFakeVmSession({ restored: false, reseeds: true });
		let egressCalls = 0;
		let detachCalls = 0;

		await expect(
			guestWake({
				url: "https://chopin.example",
				machine: "m-token",
				planner: "p-token",
				document: DOC,
				paths: f.paths,
				keysFolder: f.keysFolder,
				connectorBase: f.root,
				tokenDirectory: f.tokenDirectory,
				cpus: 4,
				memoryMiB: 8192,
				runner: RUNNER,
				fenceTimeoutMs: 25,
				signal: new AbortController().signal,
				facts: f.facts,
				requestGrant: async (_u, _m, _p, _d, _s, mem) => ({
					kind: "image",
					grant: makeGrant({
						generation: 4,
						memory: mem?.memoryRefused
							? { resume: "disk", reason: { code: "consumed" } }
							: {
								resume: "memory",
								key: { version: 1, key: MEMORY_KEY_B64URL, snapshotId: MEM_SNAP_READ },
							},
					}),
				}),
				runEngine: async opts => {
					if (opts.args[1] === "restore" && opts.args.includes("--memory-into")) {
						return {
							code: 0,
							value: {
								status: "restored",
								chain: "planner-0",
								generation: 4,
								attachedDisk: { resumesFromMemory: true },
								memory: {
									snapshotId: MEM_SNAP_READ,
									keyId: "0123456789abcdef",
									storedBytes: 100,
									files: 3,
								},
							},
						};
					}
					if (opts.args[1] === "restore") {
						return {
							code: 0,
							value: {
								status: "restored",
								chain: "planner-0",
								generation: 4,
								attachedDisk: { resumesFromMemory: false },
							},
						};
					}
					if (opts.args[1] === "detach") {
						expect(existsSync(opts.cwd)).toBe(true);
						detachCalls++;
						return { code: 0, value: { detached: true, alreadyDetached: false } };
					}
					return { code: 0, value: { ok: true } };
				},
				askHelper: async (_helper, req) => {
					if (req.op === "status") return { ok: true, op: "status", attached: false };
					if (req.op === "detach") {
						throw new Error("unexpected direct helper detach for engine-attached disk");
					}
					return { ok: true };
				},
				startVm: async (_helper, req) => (req.memory === false ? vm2.session : vm1.session),
				askFence: async () => ({
					open: false,
					waiting: "earlier-runner-tokens",
					retryAfterMs: 60_000,
				}),
				openEgress: async () => {
					egressCalls++;
				},
			}),
		).rejects.toMatchObject({ code: "planner-fence-timeout" });

		expect(egressCalls).toBe(0);
		expect(detachCalls).toBe(2);
		expect(vm1.stopCalls()).toBe(1);
		expect(vm2.stopCalls()).toBe(1);
	});

	test("openEgress refusal with other-launch stops the VM and rejects the wake", async () => {
		let f = makeFixture();
		let vm = makeFakeVmSession({ restored: false, reseeds: true });
		let seenLaunchId: string | undefined;

		await expect(
			guestWake({
				url: "https://chopin.example",
				machine: "m-token",
				planner: "p-token",
				document: DOC,
				paths: f.paths,
				keysFolder: f.keysFolder,
				connectorBase: f.root,
				tokenDirectory: f.tokenDirectory,
				cpus: 4,
				memoryMiB: 8192,
				newLaunchId: () => "vm-exact-99",
				signal: new AbortController().signal,
				facts: f.facts,
				requestGrant: async () => ({ kind: "image", grant: makeGrant({ generation: 2 }) }),
				runEngine: async opts =>
					opts.args[1] === "restore"
						? {
							code: 0,
							value: {
								status: "restored",
								chain: "planner-0",
								generation: 2,
								attachedDisk: { resumesFromMemory: false },
							},
						}
						: opts.args[1] === "detach"
						? { code: 0, value: { detached: true, alreadyDetached: false } }
						: { code: 0, value: { ok: true } },
				askHelper: okHelper,
				startVm: async () => vm.session,
				askFence: async () => ({ open: true }),
				openEgress: async (_helper, _imageId, launchId) => {
					seenLaunchId = launchId;
					throw new VmRefused("other-launch", "slot runs another VM");
				},
			}),
		).rejects.toMatchObject({ code: "other-launch" });

		expect(seenLaunchId).toBe("vm-exact-99");
		expect(vm.stopCalls()).toBe(1);
	});

	test("guestSave returns save-failed and cleans staging credentials on storageKeyArgs failure and partial credential write", async () => {
		let f = makeFixture();
		let vm = makeFakeVmSession({ restored: false, reseeds: true });
		let failKeys = false;
		let failBaseStoreWrite = false;
		let writeFile: typeof writeOwn = (path, content) => {
			if (failBaseStoreWrite && path.endsWith("base-store.json")) {
				throw new Error("ENOSPC writing base-store.json");
			}
			writeOwn(path, content);
		};

		let wakeSession = await guestWake({
			url: "https://chopin.example",
			machine: "m-token",
			planner: "p-token",
			document: DOC,
			paths: f.paths,
			keysFolder: f.keysFolder,
			connectorBase: f.root,
			tokenDirectory: f.tokenDirectory,
			cpus: 4,
			memoryMiB: 8192,
			signal: new AbortController().signal,
			facts: f.facts,
			writeFile,
			storageKeyArgs: async () => {
				if (failKeys) throw new Error("disk key unavailable");
				return { args: [], cleanup: () => {} };
			},
			requestGrant: async () => ({ kind: "image", grant: makeGrant({ generation: 2 }) }),
			runEngine: async opts =>
				opts.args[1] === "restore"
					? {
						code: 0,
						value: {
							status: "restored",
							chain: "planner-0",
							generation: 2,
							attachedDisk: { resumesFromMemory: false },
						},
					}
					: opts.args[1] === "detach"
					? { code: 0, value: { detached: true, alreadyDetached: false } }
					: { code: 0, value: { ok: true } },
			askHelper: okHelper,
			startVm: async () => vm.session,
			askFence: async () => ({ open: true }),
			openEgress: async () => {},
		});

		expect("kind" in wakeSession).toBe(false);
		if ("kind" in wakeSession) throw new Error("unexpected legacy");
		let slotDir = join(f.paths.staging, guestSlotId(DOC));

		// Key acquisition failure returns save-failed (never rejects) and cleans all staged credentials.
		failKeys = true;
		let keyFail = await wakeSession.save({
			session: "s1",
			turn: "t1",
			kind: "turn",
			sleep: false,
		});
		expect(keyFail).toEqual({
			saved: false,
			reason: "save-failed",
			message: "disk key unavailable",
		});
		expect(listFilesRecursive(slotDir)).toEqual([]);

		// Partial credential write (store.json written, base-store.json throws): cleans store.json and stops VM on sleep.
		failKeys = false;
		failBaseStoreWrite = true;
		let writeFail = await wakeSession.save({
			session: "s1",
			turn: "t2",
			kind: "turn",
			sleep: true,
		});
		expect(writeFail).toEqual({
			saved: false,
			reason: "save-failed",
			message: "ENOSPC writing base-store.json",
		});
		expect(vm.stopCalls()).toBe(1);
		expect(listFilesRecursive(slotDir)).toEqual([]);
		await wakeSession.stop();
	});

	test.skipIf(process.platform !== "linux")(
		"real runHostSnapshots parses single-JSON ckpt0 without --json-events and NDJSON events with captured",
		async () => {
			let f = makeFixture();
			// Executable fake atomic script verifying --json vs --json-events framing through real runHostSnapshots.
			let fakeEngine = join(f.root, "fake-atomic.sh");
			writeFileSync(
				fakeEngine,
				`#!/bin/sh
if [ "$2" = "host" ] && [ "$3" = "fetch" ]; then
  echo '{"ok":true}'
  exit 0
fi
if [ "$2" = "host" ] && [ "$3" = "save" ]; then
  has_events=0
  for arg in "$@"; do
    if [ "$arg" = "--json-events" ]; then has_events=1; fi
  done
  gen=1
  for arg in "$@"; do
    if [ "$arg" = "1" ]; then gen=2; fi
  done
  if [ "$has_events" = "1" ]; then
    echo '{"type":"event","event":"checkpoint-captured"}'
    echo '{"type":"result","saved":true,"generation":'"$gen"',"snapshotId":"snap-'"$gen"'","attestation":{"v":1}}'
  else
    echo '{"saved":true,"generation":'"$gen"',"snapshotId":"snap-'"$gen"'","attestation":{"v":1}}'
  fi
  exit 0
fi
echo '{"error":{"code":"unknown"}}'
exit 1
`,
			);
			chmodSync(fakeEngine, 0o755);
			let paths = { ...f.paths, engine: fakeEngine };
			let vm = makeFakeVmSession({ restored: false, reseeds: true });

			// Generation 0 ckpt0 runs WITHOUT captured -> omits --json-events -> real runHostSnapshots parses single JSON.
			let wakeSession = await guestWake({
				url: "https://chopin.example",
				machine: "m-token",
				planner: "p-token",
				document: DOC,
				paths,
				keysFolder: f.keysFolder,
				connectorBase: f.root,
				tokenDirectory: f.tokenDirectory,
				cpus: 4,
				memoryMiB: 8192,
				signal: new AbortController().signal,
				facts: f.facts,
				requestGrant: async () => ({ kind: "image", grant: makeGrant({ generation: 0 }) }),
				askHelper: okHelper,
				startVm: async () => vm.session,
				askFence: async () => ({ open: true }),
				openEgress: async () => {},
			});

			expect("kind" in wakeSession).toBe(false);
			if ("kind" in wakeSession) throw new Error("unexpected legacy");
			expect(wakeSession.ledger.generation).toBe(1);

			// Subsequent save WITH captured -> passes --json-events -> real runHostSnapshots parses NDJSON and calls captured.
			let capturedCalls = 0;
			let saved = await wakeSession.save({
				session: "s1",
				turn: "t2",
				kind: "turn",
				captured: () => {
					capturedCalls++;
				},
			});
			expect(capturedCalls).toBe(1);
			expect(saved).toEqual({
				saved: true,
				generation: 2,
				snapshot: "snap-2",
				attestation: { v: 1 },
			});
			await wakeSession.stop();
		},
	);

	test("ambiguous memory-restore reply (lost report or Atomic corrupt on malformed helper JSON) fails closed without detaching a prior VM disk or retrying", async () => {
		for (
			let mode of [
				"lost-report-after-commit",
				"corrupt-malformed-helper-json",
				"prior-vm-disk-status-false-lost-report",
			] as const
		) {
			let f = makeFixture();
			let slot = guestSlotId(DOC);
			let imagePath = join(f.paths.images, `${slot}.img`);
			let vm = makeFakeVmSession({ restored: false, reseeds: true });
			let helperAttached: "none" | "prior-vm-disk" | "this-wake" =
				mode === "prior-vm-disk-status-false-lost-report" ? "prior-vm-disk" : "none";
			let detachCalls = 0;
			let diskFallbackCalls = 0;

			let runWake = () =>
				guestWake({
					url: "https://chopin.example",
					machine: "m-token",
					planner: "p-token",
					document: DOC,
					paths: f.paths,
					keysFolder: f.keysFolder,
					connectorBase: f.root,
					tokenDirectory: f.tokenDirectory,
					cpus: 4,
					memoryMiB: 8192,
					runner: RUNNER,
					signal: new AbortController().signal,
					facts: f.facts,
					requestGrant: async (_u, _m, _p, _d, _s, mem) => ({
						kind: "image",
						grant: makeGrant({
							generation: 4,
							memory: mem?.memoryRefused
								? { resume: "disk", reason: { code: "consumed" } }
								: {
									resume: "memory",
									key: { version: 1, key: MEMORY_KEY_B64URL, snapshotId: MEM_SNAP_READ },
								},
						}),
					}),
					runEngine: async opts => {
						if (opts.args[1] === "restore" && opts.args.includes("--memory-into")) {
							writeFileSync(imagePath, "staged-memory-disk");
							if (helperAttached === "none") helperAttached = "this-wake";
							if (mode === "corrupt-malformed-helper-json") {
								return {
									code: 1,
									value: {
										error: { code: "corrupt", message: "The mount helper returned invalid JSON." },
									},
								};
							}
							return { code: 0, value: undefined };
						}
						if (opts.args[1] === "restore") {
							diskFallbackCalls++;
							return {
								code: 1,
								value: {
									error: {
										code: "io",
										helperCode: "attached",
										message: "The image is attached already.",
									},
								},
							};
						}
						return { code: 0, value: { ok: true } };
					},
					askHelper: async (_helper, req) => {
						// Real pool-image-helper status reads only `.attached`, so a prior VM `.disk` answers attached:false.
						if (req.op === "status") return { ok: true, op: "status", attached: false };
						if (req.op === "detach") {
							detachCalls++;
							helperAttached = "none";
						}
						return { ok: true };
					},
					startVm: async () => vm.session,
					askFence: async () => ({ open: true }),
					openEgress: async () => {},
				});

			await expect(runWake()).rejects.toMatchObject({ code: "attach-uncertain" });
			expect(detachCalls, mode).toBe(0);
			expect(diskFallbackCalls, mode).toBe(0);
			if (mode === "prior-vm-disk-status-false-lost-report") {
				expect<string>(helperAttached, mode).toBe("prior-vm-disk");
			}
			// Owner stays on disk marked unconfirmed, so a subsequent wake safely refuses without detaching.
			let ownerRecord = JSON.parse(
				readFileSync(join(f.paths.staging, `${slot}.owner`), "utf8"),
			) as { state?: string };
			expect(ownerRecord.state, mode).toBe("unconfirmed");
			await expect(runWake()).rejects.toMatchObject({ code: "slot-attachment-unknown" });
			expect(detachCalls, mode).toBe(0);
		}
	});

	test("pre-dispatch failures and malformed status replies never detach a prior VM disk", async () => {
		for (
			let mode of ["malformed-status", "pre-dispatch-bad-key", "pre-dispatch-storage-keys"] as const
		) {
			let f = makeFixture();
			let detachCalls = 0;
			let restoreCalls = 0;
			let priorVmDiskAttached = true;

			let run = () =>
				guestWake({
					url: "https://chopin.example",
					machine: "m-token",
					planner: "p-token",
					document: DOC,
					paths: f.paths,
					keysFolder: f.keysFolder,
					connectorBase: f.root,
					tokenDirectory: f.tokenDirectory,
					cpus: 4,
					memoryMiB: 8192,
					runner: RUNNER,
					signal: new AbortController().signal,
					facts: f.facts,
					storageKeyArgs: mode === "pre-dispatch-storage-keys"
						? async baseOnly => {
							if (!baseOnly) throw new Error("storage key unavailable before dispatch");
							return { args: [], cleanup: () => {} };
						}
						: undefined,
					requestGrant: async (_u, _m, _p, _d, _s, mem) => ({
						kind: "image",
						grant: makeGrant({
							generation: 4,
							memory: mem?.memoryRefused
								? { resume: "disk", reason: { code: "consumed" } }
								: {
									resume: "memory",
									key: {
										version: 1,
										key: mode === "pre-dispatch-bad-key"
											? Buffer.alloc(16, 1).toString("base64url")
											: MEMORY_KEY_B64URL,
										snapshotId: MEM_SNAP_READ,
									},
								},
						}),
					}),
					runEngine: async opts => {
						if (opts.args[1] === "restore") {
							restoreCalls++;
							return {
								code: 1,
								value: {
									error: {
										code: "io",
										helperCode: "attached",
										message: "The image is attached already.",
									},
								},
							};
						}
						return { code: 0, value: { ok: true } };
					},
					askHelper: async (_helper, req) => {
						if (req.op === "status") {
							return mode === "malformed-status"
								? { ok: true }
								: { ok: true, op: "status", attached: false };
						}
						if (req.op === "detach") {
							detachCalls++;
							priorVmDiskAttached = false;
						}
						return { ok: true };
					},
					startVm: async () => makeFakeVmSession({ restored: false, reseeds: true }).session,
					askFence: async () => ({ open: true }),
					openEgress: async () => {},
				});

			if (mode === "malformed-status") {
				await expect(run()).rejects.toMatchObject({ code: "snapshot-refused" });
				expect(restoreCalls).toBe(0);
			} else if (mode === "pre-dispatch-bad-key") {
				await expect(run()).rejects.toMatchObject({ code: "slot-attached" });
			} else {
				await expect(run()).rejects.toThrow("storage key unavailable before dispatch");
				expect(restoreCalls).toBe(0);
			}
			expect(detachCalls, mode).toBe(0);
			expect(priorVmDiskAttached, mode).toBe(true);
		}
	});

	test("stop retry completes detach finalization when the first .detached proof write fails", async () => {
		let f = makeFixture();
		let slot = guestSlotId(DOC);
		let imagePath = join(f.paths.images, `${slot}.img`);
		let detachedPath = join(f.paths.staging, `${slot}.detached`);
		let helperAttached = false;
		let engineChainMarker = false;
		let failNextDetachedWrite = true;
		let detachCalls = 0;

		let wake = () =>
			guestWake({
				url: "https://chopin.example",
				machine: "m-token",
				planner: "p-token",
				document: DOC,
				paths: f.paths,
				keysFolder: f.keysFolder,
				connectorBase: f.root,
				tokenDirectory: f.tokenDirectory,
				cpus: 4,
				memoryMiB: 8192,
				signal: new AbortController().signal,
				facts: f.facts,
				writeFile: (path, content) => {
					if (failNextDetachedWrite && path === detachedPath) {
						failNextDetachedWrite = false;
						throw new Error("EIO writing .detached");
					}
					writeOwn(path, content);
				},
				requestGrant: async () => ({ kind: "image", grant: makeGrant({ generation: 2 }) }),
				runEngine: async opts => {
					if (opts.args[1] === "restore") {
						if (engineChainMarker && !opts.args.includes("--force")) {
							return {
								code: 1,
								value: { error: { code: "chain-conflict", message: "needs --force" } },
							};
						}
						writeFileSync(imagePath, "wake-image");
						helperAttached = true;
						engineChainMarker = true;
						return {
							code: 0,
							value: {
								status: "restored",
								chain: "planner-0",
								generation: 2,
								attachedDisk: { resumesFromMemory: false },
							},
						};
					}
					if (opts.args[1] === "detach") {
						expect(opts.args).toEqual(["host", "detach", "--image", imagePath, "--json"]);
						expect(existsSync(opts.cwd)).toBe(true);
						detachCalls++;
						let alreadyDetached = !helperAttached;
						helperAttached = false;
						return { code: 0, value: { detached: true, alreadyDetached } };
					}
					return { code: 0, value: { ok: true } };
				},
				askHelper: async (_helper, req) => {
					if (req.op === "status") return { ok: true, op: "status", attached: false };
					if (req.op === "detach") {
						throw new Error("unexpected direct helper detach for engine-attached disk");
					}
					return { ok: true };
				},
				startVm: async () => makeFakeVmSession({ restored: false, reseeds: true }).session,
				askFence: async () => ({ open: true }),
				openEgress: async () => {},
			});

		let session = await wake();
		expect("kind" in session).toBe(false);
		if ("kind" in session) throw new Error("unexpected legacy");

		// First stop detaches helper then fails writing .detached: owner and image stay held for retry.
		await expect(session.stop()).rejects.toThrow("EIO writing .detached");
		expect(detachCalls).toBe(1);
		expect(helperAttached).toBe(false);
		expect(existsSync(join(f.paths.staging, `${slot}.owner`))).toBe(true);
		expect(existsSync(imagePath)).toBe(true);
		expect(existsSync(detachedPath)).toBe(false);

		// Retry of stop() sees not-attached, writes .detached, removes image, and releases .owner.
		await session.stop();
		expect(detachCalls).toBe(2);
		expect(existsSync(detachedPath)).toBe(true);
		expect(existsSync(imagePath)).toBe(false);
		expect(existsSync(join(f.paths.staging, `${slot}.owner`))).toBe(false);

		// Next wake passes --force over Atomic's persistent chain marker and succeeds.
		let next = await wake();
		expect("kind" in next).toBe(false);
		if ("kind" in next) throw new Error("unexpected legacy");
		await next.stop();
	});

	test("public stop detaches the owned disk and carries confirmed-detach proof over Atomic's persistent chain marker across disk and memory wakes", async () => {
		let f = makeFixture();
		let slot = guestSlotId(DOC);
		let imagePath = join(f.paths.images, `${slot}.img`);
		let detachedPath = join(f.paths.staging, `${slot}.detached`);
		let helperAttached = false;
		let engineChainMarker = false;
		let detachCalls = 0;
		let failDetach = false;
		let seenForces: boolean[] = [];

		let wakeOnce = async (mode: "disk" | "memory" = "disk") => {
			let vm = makeFakeVmSession({ restored: mode === "memory", reseeds: true });
			return guestWake({
				url: "https://chopin.example",
				machine: "m-token",
				planner: "p-token",
				document: DOC,
				paths: f.paths,
				keysFolder: f.keysFolder,
				connectorBase: f.root,
				tokenDirectory: f.tokenDirectory,
				cpus: 4,
				memoryMiB: 8192,
				...(mode === "memory" ? { runner: RUNNER } : {}),
				signal: new AbortController().signal,
				facts: f.facts,
				requestGrant: async () => ({
					kind: "image",
					grant: makeGrant({
						generation: 2,
						...(mode === "memory"
							? {
								memory: {
									resume: "memory",
									key: { version: 1, key: MEMORY_KEY_B64URL, snapshotId: MEM_SNAP_READ },
								},
							}
							: {}),
					}),
				}),
				runEngine: async opts => {
					if (opts.args[1] === "restore") {
						let forced = opts.args.includes("--force");
						seenForces.push(forced);
						if (engineChainMarker && !forced) {
							return {
								code: 1,
								value: {
									error: {
										code: "chain-conflict",
										message: "slot already holds a chain marker; pass --force",
									},
								},
							};
						}
						if (helperAttached) {
							return {
								code: 1,
								value: {
									error: {
										code: "io",
										helperCode: "attached",
										message: "The image is attached already.",
									},
								},
							};
						}
						writeFileSync(imagePath, `wake-image-${detachCalls}-${mode}`);
						helperAttached = true;
						engineChainMarker = true;
						return {
							code: 0,
							value: {
								status: "restored",
								chain: "planner-0",
								generation: 2,
								attachedDisk: { resumesFromMemory: opts.args.includes("--memory-into") },
								...(opts.args.includes("--memory-into")
									? {
										memory: {
											snapshotId: MEM_SNAP_READ,
											keyId: "0123456789abcdef",
											storedBytes: 100,
											files: 3,
										},
									}
									: {}),
							},
						};
					}
					if (opts.args[1] === "detach") {
						expect(opts.args).toEqual(["host", "detach", "--image", imagePath, "--json"]);
						expect(existsSync(opts.cwd)).toBe(true);
						detachCalls++;
						if (failDetach) throw new Error("helper unreachable");
						let alreadyDetached = !helperAttached;
						helperAttached = false;
						return { code: 0, value: { detached: true, alreadyDetached } };
					}
					return { code: 0, value: { ok: true } };
				},
				askHelper: async (_helper, req) => {
					if (req.op === "status") return { ok: true, op: "status", attached: false };
					if (req.op === "detach") {
						throw new Error("unexpected direct helper detach for engine-attached disk");
					}
					return { ok: true };
				},
				startVm: async () => vm.session,
				askFence: async () => ({ open: true }),
				openEgress: async () => {},
			});
		};

		let first = await wakeOnce("disk");
		expect("kind" in first).toBe(false);
		if ("kind" in first) throw new Error("unexpected legacy");
		expect(helperAttached).toBe(true);
		expect(engineChainMarker).toBe(true);
		expect(seenForces).toEqual([false]);

		// Concurrent second wake while first owns the slot is refused immediately.
		await expect(wakeOnce("disk")).rejects.toMatchObject({ code: "slot-busy" });

		// Stopping first detaches its attachment, writes confirmed-detach proof, and releases ownership.
		await first.stop();
		expect(helperAttached).toBe(false);
		expect(existsSync(imagePath)).toBe(false);
		expect(existsSync(detachedPath)).toBe(true);
		expect(detachCalls).toBe(1);

		// Second disk wake passes --force over Atomic's persistent chain marker and clears the consumed proof.
		let second = await wakeOnce("disk");
		expect("kind" in second).toBe(false);
		if ("kind" in second) throw new Error("unexpected legacy");
		expect(helperAttached).toBe(true);
		expect(seenForces).toEqual([false, true]);
		expect(existsSync(detachedPath)).toBe(false);

		// Idempotent repeat stop on first never detaches second's attachment.
		await first.stop();
		expect(helperAttached).toBe(true);
		expect(detachCalls).toBe(1);

		// If stop fails to confirm detach, ownership stays unconfirmed and a fresh wake safely refuses.
		failDetach = true;
		await expect(second.stop()).rejects.toThrow("helper unreachable");
		expect(helperAttached).toBe(true);
		// Retry of second.stop() once helper recovers succeeds and cleans up.
		failDetach = false;
		await second.stop();
		expect(helperAttached).toBe(false);
		expect(existsSync(detachedPath)).toBe(true);

		// Third wake via memory restore also carries --force over Atomic's persistent chain marker.
		let third = await wakeOnce("memory");
		expect("kind" in third).toBe(false);
		if ("kind" in third) throw new Error("unexpected legacy");
		expect(third.restoredFromMemory).toBe(true);
		expect(seenForces).toEqual([false, true, true]);
		expect(existsSync(detachedPath)).toBe(false);
		await third.stop();

		// A foreign file placed at imagePath after stop is never force-overwritten.
		writeFileSync(imagePath, "foreign-unowned-image");
		await expect(wakeOnce("disk")).rejects.toMatchObject({ code: "chain-conflict" });
		expect(seenForces.at(-1)).toBe(false);
		expect(readFileSync(imagePath, "utf8")).toBe("foreign-unowned-image");
		rmSync(imagePath, { force: true });

		// Leftover owner file from a crashed prior process causes a fresh wake to safely refuse before touching the helper.
		writeOwn(
			join(f.paths.staging, `${slot}.owner`),
			JSON.stringify({ ownerId: "dead-owner", state: "unconfirmed" }),
		);
		let detachBefore = detachCalls;
		await expect(wakeOnce("disk")).rejects.toMatchObject({ code: "slot-attachment-unknown" });
		expect(detachCalls).toBe(detachBefore);
	});

	test("stale wake refuses to detach a replacement attachment or delete replacement image, memory dir, or staging files", async () => {
		for (let mode of ["replace-owner", "replace-image"] as const) {
			let f = makeFixture();
			let slot = guestSlotId(DOC);
			let imagePath = join(f.paths.images, `${slot}.img`);
			let memoryDir = join(f.paths.images, `${slot}.memory`);
			let slotDir = join(f.paths.staging, slot);
			let ownerPath = join(f.paths.staging, `${slot}.owner`);
			let replacementMemoryFile = join(memoryDir, "memory-ranges");
			let replacementStoreFile = join(slotDir, "store.json");
			let replacementRecordFile = join(slotDir, "record.json");
			let replacementWakeDir = join(slotDir, "replacement-owner");
			let replacementWakeStoreFile = join(replacementWakeDir, "store.json");
			let attachedBy: "none" | "stale" | "replacement" = "none";
			let detachCalls = 0;
			let diskRestoreCalls = 0;
			let vm1 = makeFakeVmSession({ restored: true, reseeds: false });
			let originalStop = vm1.session.stop;
			vm1.session.stop = async signal => {
				await originalStop(signal);
				// Simulate a replacement attached and staging its own inputs after the earlier VM stopped.
				attachedBy = "replacement";
				if (mode === "replace-owner") {
					writeOwn(ownerPath, JSON.stringify({ ownerId: "replacement-owner", state: "active" }));
				}
				writeFileSync(imagePath, "replacement-image-bytes-do-not-overwrite");
				mkdirSync(memoryDir, { recursive: true, mode: 0o700 });
				writeFileSync(replacementMemoryFile, "replacement-memory-bytes");
				writeOwn(replacementStoreFile, "replacement-store");
				writeOwn(replacementRecordFile, "replacement-record");
				mkdirSync(replacementWakeDir, { recursive: true, mode: 0o700 });
				writeOwn(replacementWakeStoreFile, "replacement-wake-store");
			};

			await expect(
				guestWake({
					url: "https://chopin.example",
					machine: "m-token",
					planner: "p-token",
					document: DOC,
					paths: f.paths,
					keysFolder: f.keysFolder,
					connectorBase: f.root,
					tokenDirectory: f.tokenDirectory,
					cpus: 4,
					memoryMiB: 8192,
					runner: RUNNER,
					signal: new AbortController().signal,
					facts: f.facts,
					requestGrant: async (_u, _m, _p, _d, _s, mem) => ({
						kind: "image",
						grant: makeGrant({
							generation: 4,
							memory: mem?.memoryRefused
								? { resume: "disk", reason: { code: "consumed" } }
								: {
									resume: "memory",
									key: { version: 1, key: MEMORY_KEY_B64URL, snapshotId: MEM_SNAP_READ },
								},
						}),
					}),
					runEngine: async opts => {
						if (opts.args[1] === "restore" && opts.args.includes("--memory-into")) {
							writeFileSync(imagePath, "stale-memory-image");
							attachedBy = "stale";
							return {
								code: 0,
								value: {
									status: "restored",
									chain: "planner-0",
									generation: 4,
									attachedDisk: { resumesFromMemory: true },
									memory: {
										snapshotId: MEM_SNAP_READ,
										keyId: "0123456789abcdef",
										storedBytes: 100,
										files: 3,
									},
								},
							};
						}
						if (opts.args[1] === "restore") {
							diskRestoreCalls++;
							return {
								code: 0,
								value: {
									status: "restored",
									chain: "planner-0",
									generation: 4,
									attachedDisk: { resumesFromMemory: false },
								},
							};
						}
						if (opts.args[1] === "detach") {
							detachCalls++;
							attachedBy = "none";
							return { code: 0, value: { detached: true, alreadyDetached: false } };
						}
						return { code: 0, value: { ok: true } };
					},
					askHelper: async (_helper, req) => {
						if (req.op === "status") return { ok: true, op: "status", attached: false };
						if (req.op === "detach") {
							detachCalls++;
							attachedBy = "none";
						}
						return { ok: true };
					},
					startVm: async () => vm1.session,
					askFence: async () => ({ open: true }),
					openEgress: async () => {},
				}),
			).rejects.toMatchObject({ code: "slot-replaced" });

			// Replacement attachment, source image, memory dir, and staging inputs must be untouched.
			expect(detachCalls, mode).toBe(0);
			expect(diskRestoreCalls, mode).toBe(0);
			expect<string>(attachedBy, mode).toBe("replacement");
			expect(readFileSync(imagePath, "utf8"), mode).toBe(
				"replacement-image-bytes-do-not-overwrite",
			);
			expect(readFileSync(replacementMemoryFile, "utf8"), mode).toBe("replacement-memory-bytes");
			expect(readFileSync(replacementStoreFile, "utf8"), mode).toBe("replacement-store");
			expect(readFileSync(replacementRecordFile, "utf8"), mode).toBe("replacement-record");
			expect(readFileSync(replacementWakeStoreFile, "utf8"), mode).toBe("replacement-wake-store");
		}
	});

	test("prior helper attachment without an owner record receives no detach on status, definite attached refusal, or pre-commit memory refusal", async () => {
		for (
			let scenario of [
				"status-mounted",
				"status-vm-disk",
				"disk-attached-refusal",
				"gen0-attached-refusal",
				"memory-precommit-then-attached",
			] as const
		) {
			let f = makeFixture();
			let slot = guestSlotId(DOC);
			let imagePath = join(f.paths.images, `${slot}.img`);
			let detachCalls = 0;
			let restoreCalls = 0;
			let priorAttached = true;

			await expect(
				guestWake({
					url: "https://chopin.example",
					machine: "m-token",
					planner: "p-token",
					document: DOC,
					paths: f.paths,
					keysFolder: f.keysFolder,
					connectorBase: f.root,
					tokenDirectory: f.tokenDirectory,
					cpus: 4,
					memoryMiB: 8192,
					...(scenario === "memory-precommit-then-attached" ? { runner: RUNNER } : {}),
					signal: new AbortController().signal,
					facts: f.facts,
					requestGrant: async (_u, _m, _p, _d, _s, mem) => ({
						kind: "image",
						grant: makeGrant({
							generation: scenario === "gen0-attached-refusal" ? 0 : 4,
							...(scenario === "memory-precommit-then-attached"
								? {
									memory: mem?.memoryRefused
										? { resume: "disk", reason: { code: "consumed" } }
										: {
											resume: "memory",
											key: { version: 1, key: MEMORY_KEY_B64URL, snapshotId: MEM_SNAP_READ },
										},
								}
								: {}),
						}),
					}),
					runEngine: async opts => {
						if (opts.args[1] === "fetch" && opts.args.includes(imagePath)) {
							writeFileSync(imagePath, "gen0-built-image");
							return { code: 0, value: { ok: true } };
						}
						if (opts.args[1] === "restore") {
							restoreCalls++;
							if (
								scenario === "memory-precommit-then-attached" && opts.args.includes("--memory-into")
							) {
								return {
									code: 1,
									value: { error: { code: "memory-missing", message: "missing memory" } },
								};
							}
							writeFileSync(imagePath, "newly-built-before-helper-refusal");
							return {
								code: 1,
								value: {
									error: {
										code: "io",
										helperCode: "attached",
										message: "The image is attached already.",
									},
								},
							};
						}
						return { code: 0, value: { ok: true } };
					},
					askHelper: async (_helper, req) => {
						if (req.op === "status") {
							if (scenario === "status-vm-disk") {
								return {
									ok: true,
									op: "status",
									attached: false,
									disk: { document: DOC, generation: 4, memory: false },
								};
							}
							return { ok: true, op: "status", attached: scenario === "status-mounted" };
						}
						if (req.op === "attach-disk" && priorAttached) {
							throw new ConnectorError(
								"pool-image-attached",
								"The pool image is already attached.",
							);
						}
						if (req.op === "detach") {
							detachCalls++;
							priorAttached = false;
						}
						return { ok: true };
					},
					startVm: async () => makeFakeVmSession({ restored: false, reseeds: true }).session,
					askFence: async () => ({ open: true }),
					openEgress: async () => {},
				}),
			).rejects.toMatchObject({ code: "slot-attached" });

			expect(detachCalls, scenario).toBe(0);
			expect(priorAttached, scenario).toBe(true);
			if (scenario === "status-mounted" || scenario === "status-vm-disk") {
				expect(restoreCalls, scenario).toBe(0);
			}
			expect(existsSync(join(f.paths.staging, `${slot}.detached`)), scenario).toBe(false);
			expect(existsSync(join(f.paths.staging, `${slot}.owner`)), scenario).toBe(false);
		}
	});

	test("partial credential write failure during initial wake cleans up store.json and releases slot ownership", async () => {
		let f = makeFixture();
		let slot = guestSlotId(DOC);
		let slotDir = join(f.paths.staging, slot);

		await expect(
			guestWake({
				url: "https://chopin.example",
				machine: "m-token",
				planner: "p-token",
				document: DOC,
				paths: f.paths,
				keysFolder: f.keysFolder,
				connectorBase: f.root,
				tokenDirectory: f.tokenDirectory,
				cpus: 4,
				memoryMiB: 8192,
				signal: new AbortController().signal,
				facts: f.facts,
				writeFile: (path, content) => {
					if (path.endsWith("base-store.json")) {
						throw new Error("ENOSPC writing base-store.json");
					}
					writeOwn(path, content);
				},
				requestGrant: async () => ({ kind: "image", grant: makeGrant({ generation: 2 }) }),
				runEngine: async () => ({ code: 0, value: { ok: true } }),
				askHelper: okHelper,
				startVm: async () => makeFakeVmSession({ restored: false, reseeds: true }).session,
				askFence: async () => ({ open: true }),
				openEgress: async () => {},
			}),
		).rejects.toThrow("ENOSPC writing base-store.json");

		expect(listFilesRecursive(slotDir)).toEqual([]);
		expect(existsSync(join(f.paths.staging, `${slot}.owner`))).toBe(false);
	});

	test("memory fallback uses a fresh launchId so stale openEgress for the first start is refused, and duplicate launchIds are rejected before startVm", async () => {
		let f = makeFixture();
		let slot = guestSlotId(DOC);
		let vm1 = makeFakeVmSession({ restored: true, reseeds: false });
		let vm2 = makeFakeVmSession({ restored: false, reseeds: true });
		let runningLaunchId: string | undefined;
		let startedIds: string[] = [];
		let egressRequests: Array<{ op?: string; imageId?: string; launchId?: string }> = [];
		let helperSocketPath = join(f.root, "helper-egress.sock");
		let helperServer = process.platform === "linux"
			? Bun.listen({
				unix: helperSocketPath,
				socket: {
					data(socket, data) {
						let req = JSON.parse(data.toString()) as {
							op?: string;
							imageId?: string;
							launchId?: string;
						};
						egressRequests.push(req);
						let reply = req.op === "open-egress" && req.imageId === slot
								&& req.launchId === runningLaunchId
							? { ok: true, op: "open-egress" }
							: { ok: false, op: "open-egress", code: "other-launch" };
						socket.end(`${JSON.stringify(reply)}\n`);
					},
				},
			})
			: undefined;
		let staleEgressError: unknown;
		try {
			let wakeSession = await guestWake({
				url: "https://chopin.example",
				machine: "m-token",
				planner: "p-token",
				document: DOC,
				paths: { ...f.paths, helper: helperServer ? helperSocketPath : f.paths.helper },
				keysFolder: f.keysFolder,
				connectorBase: f.root,
				tokenDirectory: f.tokenDirectory,
				cpus: 4,
				memoryMiB: 8192,
				runner: RUNNER,
				signal: new AbortController().signal,
				facts: f.facts,
				requestGrant: async (_u, _m, _p, _d, _s, mem) => ({
					kind: "image",
					grant: makeGrant({
						generation: 4,
						memory: mem?.memoryRefused
							? { resume: "disk", reason: { code: "consumed" } }
							: {
								resume: "memory",
								key: { version: 1, key: MEMORY_KEY_B64URL, snapshotId: MEM_SNAP_READ },
							},
					}),
				}),
				runEngine: async opts => {
					if (opts.args[1] === "restore" && opts.args.includes("--memory-into")) {
						return {
							code: 0,
							value: {
								status: "restored",
								chain: "planner-0",
								generation: 4,
								attachedDisk: { resumesFromMemory: true },
								memory: {
									snapshotId: MEM_SNAP_READ,
									keyId: "0123456789abcdef",
									storedBytes: 100,
									files: 3,
								},
							},
						};
					}
					if (opts.args[1] === "restore") {
						return {
							code: 0,
							value: {
								status: "restored",
								chain: "planner-0",
								generation: 4,
								attachedDisk: { resumesFromMemory: false },
							},
						};
					}
					if (opts.args[1] === "detach") {
						return { code: 0, value: { detached: true, alreadyDetached: false } };
					}
					return { code: 0, value: { ok: true } };
				},
				askHelper: okHelper,
				startVm: async (_helper, req) => {
					startedIds.push(req.launchId);
					runningLaunchId = req.launchId;
					return req.memory === false ? vm2.session : vm1.session;
				},
				askFence: async () => ({ open: true }),
				openEgress: async (helper, imageId, launchId, signal) => {
					if (helperServer) {
						staleEgressError = await openEgress(helper, imageId, startedIds[0]!, signal).catch(
							error => error,
						);
						await openEgress(helper, imageId, launchId, signal);
						return;
					}
					if (startedIds[0] !== runningLaunchId) {
						staleEgressError = new VmRefused("other-launch", `slot runs ${runningLaunchId}`);
					}
					if (launchId !== runningLaunchId) {
						throw new VmRefused("other-launch", `slot runs ${runningLaunchId}`);
					}
				},
			});

			expect("kind" in wakeSession).toBe(false);
			if ("kind" in wakeSession) throw new Error("unexpected legacy");
			expect(startedIds).toHaveLength(2);
			expect(startedIds[0]).not.toBe(startedIds[1]);
			expect(staleEgressError).toBeInstanceOf(VmRefused);
			expect((staleEgressError as VmRefused).code).toBe("other-launch");
			if (helperServer) {
				expect(egressRequests).toEqual([
					{ op: "open-egress", imageId: slot, launchId: startedIds[0] },
					{ op: "open-egress", imageId: slot, launchId: startedIds[1] },
				]);
			}
			await wakeSession.stop();
		} finally {
			helperServer?.stop(true);
		}

		// A duplicate launchId generator is refused before reaching startVm a second time.
		let f2 = makeFixture();
		let dupStarts = 0;
		await expect(
			guestWake({
				url: "https://chopin.example",
				machine: "m-token",
				planner: "p-token",
				document: DOC,
				paths: f2.paths,
				keysFolder: f2.keysFolder,
				connectorBase: f2.root,
				tokenDirectory: f2.tokenDirectory,
				cpus: 4,
				memoryMiB: 8192,
				runner: RUNNER,
				newLaunchId: () => "vm-duplicate",
				signal: new AbortController().signal,
				facts: f2.facts,
				requestGrant: async (_u, _m, _p, _d, _s, mem) => ({
					kind: "image",
					grant: makeGrant({
						generation: 4,
						memory: mem?.memoryRefused
							? { resume: "disk", reason: { code: "consumed" } }
							: {
								resume: "memory",
								key: { version: 1, key: MEMORY_KEY_B64URL, snapshotId: MEM_SNAP_READ },
							},
					}),
				}),
				runEngine: async opts => {
					if (opts.args[1] === "restore" && opts.args.includes("--memory-into")) {
						return {
							code: 0,
							value: {
								status: "restored",
								chain: "planner-0",
								generation: 4,
								attachedDisk: { resumesFromMemory: true },
								memory: {
									snapshotId: MEM_SNAP_READ,
									keyId: "0123456789abcdef",
									storedBytes: 100,
									files: 3,
								},
							},
						};
					}
					if (opts.args[1] === "restore") {
						return {
							code: 0,
							value: {
								status: "restored",
								chain: "planner-0",
								generation: 4,
								attachedDisk: { resumesFromMemory: false },
							},
						};
					}
					if (opts.args[1] === "detach") {
						return { code: 0, value: { detached: true, alreadyDetached: false } };
					}
					return { code: 0, value: { ok: true } };
				},
				askHelper: okHelper,
				startVm: async () => {
					dupStarts++;
					return makeFakeVmSession({ restored: true, reseeds: false }).session;
				},
				askFence: async () => ({ open: true }),
				openEgress: async () => {},
			}),
		).rejects.toMatchObject({ code: "launch-reused" });
		expect(dupStarts).toBe(1);
	});

	test("gen-0 direct attach-disk sends returned attachment token on stop, retry, and cleanup, omits it on legacy helpers, and refuses malformed tokens", async () => {
		const TOKEN = "0123456789abcdef0123456789abcdef";
		let slot = guestSlotId(DOC);

		// 1. New helper returns 32-hex attachment: stop() and .detached-EIO retry send exact token; token never leaks.
		{
			let f = makeFixture();
			let imagePath = join(f.paths.images, `${slot}.img`);
			let detachedPath = join(f.paths.staging, `${slot}.detached`);
			let detachRequests: Array<Record<string, unknown>> = [];
			let attached = false;
			let failFirstDetachedWrite = true;

			let session = await guestWake({
				url: "https://chopin.example",
				machine: "m-token",
				planner: "p-token",
				document: DOC,
				paths: f.paths,
				keysFolder: f.keysFolder,
				connectorBase: f.root,
				tokenDirectory: f.tokenDirectory,
				cpus: 4,
				memoryMiB: 8192,
				signal: new AbortController().signal,
				facts: f.facts,
				writeFile: (path, content) => {
					if (failFirstDetachedWrite && path === detachedPath) {
						failFirstDetachedWrite = false;
						throw new Error("EIO writing .detached");
					}
					writeOwn(path, content);
				},
				requestGrant: async () => ({ kind: "image", grant: makeGrant({ generation: 0 }) }),
				runEngine: async opts => {
					if (opts.args[1] === "fetch" && opts.args.includes(imagePath)) {
						writeFileSync(imagePath, "gen0-disk");
						return { code: 0, value: { ok: true } };
					}
					if (opts.args[1] === "save") {
						return {
							code: 0,
							value: { saved: true, generation: 1, snapshotId: "snap-1", attestation: { v: 1 } },
						};
					}
					if (opts.args[1] === "detach") {
						throw new Error(
							"gen-0 helper-attached disk must detach via askHelper, not host detach",
						);
					}
					return { code: 0, value: { ok: true } };
				},
				askHelper: async (_helper, req) => {
					if (req.op === "status") return { ok: true, op: "status", attached: false };
					if (req.op === "attach-disk") {
						attached = true;
						return { ok: true, op: "attach-disk", memory: false, attachment: TOKEN };
					}
					if (req.op === "detach") {
						detachRequests.push(req);
						if (!attached) throw new ConnectorError("pool-image-not-attached", "already detached");
						if (req.attachment !== TOKEN) {
							throw new ConnectorError("pool-image-other-owner", "other-owner");
						}
						attached = false;
						return { ok: true, op: "detach" };
					}
					return { ok: true };
				},
				startVm: async () => makeFakeVmSession({ restored: false, reseeds: true }).session,
				askFence: async () => ({ open: true }),
				openEgress: async () => {},
			});
			expect("kind" in session).toBe(false);
			if ("kind" in session) throw new Error("unexpected legacy");
			expect(JSON.stringify(session)).not.toContain(TOKEN);

			// First stop detaches with TOKEN, then fails writing .detached.
			await expect(session.stop()).rejects.toThrow("EIO writing .detached");
			expect(detachRequests).toEqual([{ op: "detach", imageId: slot, attachment: TOKEN }]);
			expect(attached).toBe(false);

			// Retry sends exact TOKEN again, gets not-attached, writes .detached (without token), removes image.
			await session.stop();
			expect(detachRequests).toEqual([
				{ op: "detach", imageId: slot, attachment: TOKEN },
				{ op: "detach", imageId: slot, attachment: TOKEN },
			]);
			expect(readFileSync(detachedPath, "utf8")).not.toContain(TOKEN);
			expect(existsSync(imagePath)).toBe(false);
			expect(existsSync(join(f.paths.staging, `${slot}.owner`))).toBe(false);
		}

		// 2. Gen-0 other-owner refusal on detach propagates and preserves image + .owner (never writes .detached).
		{
			let f = makeFixture();
			let imagePath = join(f.paths.images, `${slot}.img`);
			let detachedPath = join(f.paths.staging, `${slot}.detached`);
			let session = await guestWake({
				url: "https://chopin.example",
				machine: "m-token",
				planner: "p-token",
				document: DOC,
				paths: f.paths,
				keysFolder: f.keysFolder,
				connectorBase: f.root,
				tokenDirectory: f.tokenDirectory,
				cpus: 4,
				memoryMiB: 8192,
				signal: new AbortController().signal,
				facts: f.facts,
				requestGrant: async () => ({ kind: "image", grant: makeGrant({ generation: 0 }) }),
				runEngine: async opts => {
					if (opts.args[1] === "fetch" && opts.args.includes(imagePath)) {
						writeFileSync(imagePath, "gen0-disk-other-owner");
						return { code: 0, value: { ok: true } };
					}
					if (opts.args[1] === "save") {
						return {
							code: 0,
							value: { saved: true, generation: 1, snapshotId: "snap-1", attestation: { v: 1 } },
						};
					}
					return { code: 0, value: { ok: true } };
				},
				askHelper: async (_helper, req) => {
					if (req.op === "status") return { ok: true, op: "status", attached: false };
					if (req.op === "attach-disk") {
						return { ok: true, op: "attach-disk", memory: false, attachment: TOKEN };
					}
					if (req.op === "detach") {
						throw new ConnectorError(
							"pool-image-helper-failed",
							"The pool image helper refused detach (other-owner).",
						);
					}
					return { ok: true };
				},
				startVm: async () => makeFakeVmSession({ restored: false, reseeds: true }).session,
				askFence: async () => ({ open: true }),
				openEgress: async () => {},
			});
			expect("kind" in session).toBe(false);
			if ("kind" in session) throw new Error("unexpected legacy");
			await expect(session.stop()).rejects.toThrow("other-owner");
			expect(existsSync(detachedPath)).toBe(false);
			expect(existsSync(imagePath)).toBe(true);
			expect(existsSync(join(f.paths.staging, `${slot}.owner`))).toBe(true);
		}

		// 3. Legacy helper (attachment omitted) sends name-only detach with no attachment key.
		{
			let f = makeFixture();
			let imagePath = join(f.paths.images, `${slot}.img`);
			let detachRequests: Array<Record<string, unknown>> = [];
			let session = await guestWake({
				url: "https://chopin.example",
				machine: "m-token",
				planner: "p-token",
				document: DOC,
				paths: f.paths,
				keysFolder: f.keysFolder,
				connectorBase: f.root,
				tokenDirectory: f.tokenDirectory,
				cpus: 4,
				memoryMiB: 8192,
				signal: new AbortController().signal,
				facts: f.facts,
				requestGrant: async () => ({ kind: "image", grant: makeGrant({ generation: 0 }) }),
				runEngine: async opts => {
					if (opts.args[1] === "fetch" && opts.args.includes(imagePath)) {
						writeFileSync(imagePath, "gen0-legacy");
						return { code: 0, value: { ok: true } };
					}
					if (opts.args[1] === "save") {
						return {
							code: 0,
							value: { saved: true, generation: 1, snapshotId: "snap-1", attestation: { v: 1 } },
						};
					}
					return { code: 0, value: { ok: true } };
				},
				askHelper: async (_helper, req) => {
					if (req.op === "status") return { ok: true, op: "status", attached: false };
					if (req.op === "attach-disk") return { ok: true, op: "attach-disk", memory: false };
					if (req.op === "detach") {
						detachRequests.push(req);
						return { ok: true, op: "detach" };
					}
					return { ok: true };
				},
				startVm: async () => makeFakeVmSession({ restored: false, reseeds: true }).session,
				askFence: async () => ({ open: true }),
				openEgress: async () => {},
			});
			expect("kind" in session).toBe(false);
			if ("kind" in session) throw new Error("unexpected legacy");
			await session.stop();
			expect(detachRequests).toEqual([{ op: "detach", imageId: slot }]);
			expect("attachment" in detachRequests[0]!).toBe(false);
		}

		// 4. Malformed attachment token fails closed: marks .owner unconfirmed and sends zero detach calls.
		for (
			let bad of [
				null,
				"",
				"0123456789ABCDEF0123456789abcdef",
				"0123456789abcdef0123456789abcde",
				"0123456789abcdef0123456789abcdef0",
				1234,
			]
		) {
			let f = makeFixture();
			let imagePath = join(f.paths.images, `${slot}.img`);
			let detachCalls = 0;
			await expect(
				guestWake({
					url: "https://chopin.example",
					machine: "m-token",
					planner: "p-token",
					document: DOC,
					paths: f.paths,
					keysFolder: f.keysFolder,
					connectorBase: f.root,
					tokenDirectory: f.tokenDirectory,
					cpus: 4,
					memoryMiB: 8192,
					signal: new AbortController().signal,
					facts: f.facts,
					requestGrant: async () => ({ kind: "image", grant: makeGrant({ generation: 0 }) }),
					runEngine: async opts => {
						if (opts.args[1] === "fetch" && opts.args.includes(imagePath)) {
							writeFileSync(imagePath, "gen0-bad-token");
							return { code: 0, value: { ok: true } };
						}
						if (opts.args[1] === "detach") {
							detachCalls++;
							return { code: 0, value: { detached: true, alreadyDetached: false } };
						}
						return { code: 0, value: { ok: true } };
					},
					askHelper: async (_helper, req) => {
						if (req.op === "status") return { ok: true, op: "status", attached: false };
						if (req.op === "attach-disk") {
							return { ok: true, op: "attach-disk", memory: false, attachment: bad };
						}
						if (req.op === "detach") {
							detachCalls++;
							return { ok: true, op: "detach" };
						}
						return { ok: true };
					},
					startVm: async () => {
						throw new Error("startVm must not run after malformed attachment");
					},
					askFence: async () => ({ open: true }),
					openEgress: async () => {},
				}),
			).rejects.toMatchObject({ code: "snapshot-refused" });
			expect(detachCalls).toBe(0);
			let owner = JSON.parse(readFileSync(join(f.paths.staging, `${slot}.owner`), "utf8")) as {
				state?: string;
			};
			expect(owner.state).toBe("unconfirmed");
		}
	});

	test("engine-attached restore detaches via host detach with wakeDir intact during outer finally and refuses on host detach failure", async () => {
		let slot = guestSlotId(DOC);

		// 1. Failure after restore (outer finally): wakeDir still exists when host detach runs, then is removed.
		{
			let f = makeFixture();
			let imagePath = join(f.paths.images, `${slot}.img`);
			let detachedPath = join(f.paths.staging, `${slot}.detached`);
			let seenDetachEnv: Record<string, unknown> | undefined;
			let seenWakeDir: string | undefined;
			let wakeDirExistedDuringDetach = false;
			let directHelperDetaches = 0;

			await expect(
				guestWake({
					url: "https://chopin.example",
					machine: "m-token",
					planner: "p-token",
					document: DOC,
					paths: f.paths,
					keysFolder: f.keysFolder,
					connectorBase: f.root,
					tokenDirectory: f.tokenDirectory,
					cpus: 4,
					memoryMiB: 8192,
					signal: new AbortController().signal,
					facts: f.facts,
					requestGrant: async () => ({ kind: "image", grant: makeGrant({ generation: 2 }) }),
					runEngine: async opts => {
						if (opts.args[1] === "restore") {
							writeFileSync(imagePath, "engine-restored");
							return {
								code: 0,
								value: {
									status: "restored",
									chain: "planner-0",
									generation: 2,
									attachedDisk: { resumesFromMemory: false },
								},
							};
						}
						if (opts.args[1] === "detach") {
							expect(opts.args).toEqual(["host", "detach", "--image", imagePath, "--json"]);
							seenDetachEnv = opts.env;
							seenWakeDir = opts.cwd;
							wakeDirExistedDuringDetach = existsSync(opts.cwd);
							return { code: 0, value: { detached: true, alreadyDetached: false } };
						}
						return { code: 0, value: { ok: true } };
					},
					askHelper: async (_helper, req) => {
						if (req.op === "status") return { ok: true, op: "status", attached: false };
						if (req.op === "detach") directHelperDetaches++;
						return { ok: true };
					},
					startVm: async () => {
						throw new VmRefused("boot-timeout", "guest did not boot");
					},
					askFence: async () => ({ open: true }),
					openEgress: async () => {},
				}),
			).rejects.toThrow("guest did not boot");

			expect(directHelperDetaches).toBe(0);
			expect(wakeDirExistedDuringDetach).toBe(true);
			expect(seenWakeDir && existsSync(seenWakeDir)).toBe(false);
			expect(seenDetachEnv).toEqual({
				imageDir: f.paths.images,
				mountHelper: f.paths.helper,
				helperImageDir: f.paths.images,
				helperSlotDir: f.paths.slotsDirectory,
			});
			expect(existsSync(detachedPath)).toBe(true);
			expect(existsSync(imagePath)).toBe(false);
			expect(existsSync(join(f.paths.staging, `${slot}.owner`))).toBe(false);
		}

		// 2. host detach returning non-zero / other-owner fails stop() without writing .detached or deleting image.
		{
			let f = makeFixture();
			let imagePath = join(f.paths.images, `${slot}.img`);
			let detachedPath = join(f.paths.staging, `${slot}.detached`);
			let session = await guestWake({
				url: "https://chopin.example",
				machine: "m-token",
				planner: "p-token",
				document: DOC,
				paths: f.paths,
				keysFolder: f.keysFolder,
				connectorBase: f.root,
				tokenDirectory: f.tokenDirectory,
				cpus: 4,
				memoryMiB: 8192,
				signal: new AbortController().signal,
				facts: f.facts,
				requestGrant: async () => ({ kind: "image", grant: makeGrant({ generation: 2 }) }),
				runEngine: async opts => {
					if (opts.args[1] === "restore") {
						writeFileSync(imagePath, "engine-other-owner");
						return {
							code: 0,
							value: {
								status: "restored",
								chain: "planner-0",
								generation: 2,
								attachedDisk: { resumesFromMemory: false },
							},
						};
					}
					if (opts.args[1] === "detach") {
						return {
							code: 1,
							value: {
								error: { code: "io", helperCode: "other-owner", message: "other-owner" },
							},
						};
					}
					return { code: 0, value: { ok: true } };
				},
				askHelper: okHelper,
				startVm: async () => makeFakeVmSession({ restored: false, reseeds: true }).session,
				askFence: async () => ({ open: true }),
				openEgress: async () => {},
			});
			expect("kind" in session).toBe(false);
			if ("kind" in session) throw new Error("unexpected legacy");
			await expect(session.stop()).rejects.toMatchObject({ code: "io" });
			expect(existsSync(detachedPath)).toBe(false);
			expect(existsSync(imagePath)).toBe(true);
			expect(existsSync(join(f.paths.staging, `${slot}.owner`))).toBe(true);
		}
	});

	test("a failed guest disk restore passes grant secrets and logs redacted stderr to the machine log", async () => {
		let f = makeFixture();
		let errorLogs: string[] = [];
		let seenSecrets: readonly string[] | undefined;
		let grant = makeGrant({ generation: 2 });
		await expect(
			guestWake({
				url: "https://chopin.example",
				machine: "m-token",
				planner: "p-token",
				document: DOC,
				paths: f.paths,
				keysFolder: f.keysFolder,
				connectorBase: f.root,
				tokenDirectory: f.tokenDirectory,
				cpus: 4,
				memoryMiB: 8192,
				runner: RUNNER,
				signal: new AbortController().signal,
				facts: f.facts,
				log: { say: () => {}, error: line => errorLogs.push(line) },
				requestGrant: async () => ({ kind: "image", grant }),
				runEngine: async opts => {
					if (opts.args[1] === "restore") {
						seenSecrets = opts.secrets;
						return {
							code: 1,
							value: { error: { code: "restore-refused" } },
							stderr: "block checksum mismatch after [redacted]",
						};
					}
					return { code: 0, value: { ok: true } };
				},
				askHelper: okHelper,
				startVm: async () => {
					throw new Error("should not start VM");
				},
				askFence: async () => ({ open: true }),
				openEgress: async () => {},
			}),
		).rejects.toMatchObject({
			code: "restore-refused",
			message: "Couldn't restore and attach the Planner's disk image.",
		});
		expect(seenSecrets).toContain(grant.credential.sas);
		expect(seenSecrets).toContain(grant.base.credential.sas);
		expect(errorLogs.length).toBe(1);
		expect(errorLogs[0]).toContain("Guest snapshot restore failed");
		expect(errorLogs[0]).toContain("(restore-refused)");
		expect(errorLogs[0]).toContain("block checksum mismatch after [redacted]");
	});
});
