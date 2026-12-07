import { createHash, randomBytes } from "node:crypto";
import {
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statfsSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { writeOwn } from "./ai-agent";
import { background } from "./background";
import type { GuestLauncher } from "./guest-channel";
import { mirrorCredentials, readCredentials } from "./guest-credentials";
import { awaitPlannerFence, type PlannerFence } from "./guest-fence";
import { guestLaunchPlan } from "./guest-launch";
import { GUEST_NO_PROXY } from "./launch-spec";
import { askPlannerFence, requestSnapshotGrant, snapshotAlias } from "./machine";
import { ConnectorError } from "./mcp";
import { askImageHelper, plainCode } from "./pool-image-helper";
import { delay } from "./reconnect";
import type { Launch, Spawned } from "./sandbox";
import { type HostSnapshotPaths, runHostSnapshots } from "./snapshot-engine";
import {
	MEMORY_REFUSALS,
	type MemoryRefusalCode,
	type RestoreCompatibility,
	type SnapshotGrant,
	type SnapshotGrantResult,
	type SnapshotMemoryKey,
} from "./snapshot-grant";
import { snapshotObject } from "./snapshot-json";
import type {
	SnapshotSavedMemory,
	SnapshotSaveRequest,
	SnapshotServiceResult,
	SnapshotWakeReport,
} from "./snapshot-service";
import { spawnInGuest } from "./vm-launch";
import { openEgress, type StartVm, VmRefused, type VmSession } from "./vm-session";

export const RESTORE_DEADLINE_MS = 60_000;
export const FENCE_TIMEOUT_MS = 30_000;
export const SLEEP_SAVE_MIN_MS = 300_000;
export const SLEEP_SAVE_MS = 15 * 60_000;
const STOP_BUSY_ATTEMPTS = 5;
const STOP_BUSY_WAIT_MS = 1_000;
const CLOCK_SKEW_LOG_NS = 1_000_000_000n;
const SCANNED_BYTES = 8;
const MEMORY_KEY_ID = /^[0-9a-f]{16}$/;
const SNAPSHOT_ID = /^[A-Za-z0-9_-]{1,256}$/;
const MEMORY_FILESYSTEMS = new Set([0x01021994, 0x858458f6]);
const MEMORY_REFUSAL_SET = new Set<string>(MEMORY_REFUSALS);
const STORE_ERRORS = new Set([
	"no-storage",
	"bad-storage-url",
	"credentials-missing",
	"credentials-invalid",
	"credentials-expired",
	"access-denied",
	"unreachable",
	"throttled",
]);

export type MemoryKeyFacts = {
	lstat(path: string): { uid: number; mode: number; isDirectory(): boolean };
	realpath(path: string): string;
	statfs(path: string): { type: number };
	swaps(): string;
	corePattern(): string;
	limits(): string;
	uid: number;
};

export const HOST_MEMORY_KEY_FACTS: MemoryKeyFacts = {
	lstat: path => lstatSync(path),
	realpath: path => realpathSync(path),
	statfs: path => statfsSync(path),
	swaps: () => readFileSync("/proc/swaps", "utf8"),
	corePattern: () => readFileSync("/proc/sys/kernel/core_pattern", "utf8"),
	limits: () => readFileSync("/proc/self/limits", "utf8"),
	get uid() {
		return process.getuid!();
	},
};

export function privateMemoryFolder(
	folder: string | undefined,
	facts: MemoryKeyFacts = HOST_MEMORY_KEY_FACTS,
) {
	if (!folder || !isAbsolute(folder)) return false;
	try {
		let entry = facts.lstat(folder);
		if (
			!entry.isDirectory() || facts.realpath(folder) !== resolve(folder)
			|| entry.uid !== facts.uid || (entry.mode & 0o777) !== 0o700
			|| !MEMORY_FILESYSTEMS.has(facts.statfs(folder).type >>> 0)
		) return false;
		for (let above = dirname(resolve(folder));; above = dirname(above)) {
			let parent = facts.lstat(above);
			if (
				!parent.isDirectory() || (parent.uid !== 0 && parent.uid !== facts.uid)
				|| ((parent.mode & 0o022) !== 0 && (parent.mode & 0o1000) === 0)
			) return false;
			if (dirname(above) === above) return true;
		}
	} catch {
		return false;
	}
}

export function swapOff(facts: MemoryKeyFacts = HOST_MEMORY_KEY_FACTS) {
	try {
		return facts.swaps().split("\n").slice(1).every(line => !line.trim());
	} catch {
		return false;
	}
}

export function coreDumpsOff(facts: MemoryKeyFacts = HOST_MEMORY_KEY_FACTS) {
	try {
		let pattern = facts.corePattern().trim();
		if (!pattern || pattern.startsWith("|")) return false;
		let line = facts.limits().split("\n").find(entry => entry.startsWith("Max core file size"));
		if (!line) return false;
		let match = /^Max core file size\s+(\S+)\s+(\S+)/.exec(line);
		return match?.[1] === "0" && match?.[2] === "0";
	} catch {
		return false;
	}
}

export function verifyMemoryKeyHost(
	keysFolder: string | undefined,
	facts: MemoryKeyFacts = HOST_MEMORY_KEY_FACTS,
) {
	return coreDumpsOff(facts) && swapOff(facts) && privateMemoryFolder(keysFolder, facts);
}

export async function withMemoryKeyFile<T>(
	keysFolder: string | undefined,
	key: SnapshotMemoryKey,
	facts: MemoryKeyFacts,
	use: (path: string) => Promise<T>,
): Promise<T> {
	if (!verifyMemoryKeyHost(keysFolder, facts) || !keysFolder) {
		throw new GuestWakeError(
			"state-unavailable",
			"This pool machine cannot hold memory encryption keys safely in memory.",
		);
	}
	let decoded = Buffer.from(key.key, "base64url");
	if (decoded.length !== 32 || decoded.toString("base64url") !== key.key) {
		throw new GuestWakeError("bad-snapshot", "The memory encryption key is malformed.");
	}
	let folder = mkdtempSync(join(keysFolder, "memkey-"));
	try {
		let file = join(folder, "memory.key");
		writeFileSync(file, decoded, { mode: 0o600, flag: "wx" });
		return await use(file);
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}

async function withAbort<T>(
	promise: Promise<T>,
	signal: AbortSignal,
	onAbort?: () => void,
): Promise<T> {
	signal.throwIfAborted();
	let stop!: () => void;
	let aborted = new Promise<never>((_, reject) => {
		stop = () => {
			onAbort?.();
			reject(signal.reason instanceof Error ? signal.reason : new Error("Aborted."));
		};
		signal.addEventListener("abort", stop, { once: true });
	});
	try {
		return await Promise.race([promise, aborted]);
	} finally {
		signal.removeEventListener("abort", stop);
	}
}

export class GuestWakeError extends Error {
	override name = "GuestWakeError";
	constructor(readonly code: string, message: string, options?: ErrorOptions) {
		super(message, options);
	}
}

export type GuestWakeLedger = {
	document: string;
	chain: string;
	base: string;
	attached: number;
	generation: number;
	turn?: string;
};

export type GuestWakeLog = {
	say(line: string): void;
	error(line: string): void;
};

export type GuestWakeMetrics = {
	saveTooLargeCount: number;
	clockSkewMs?: number;
};

export type GuestWakeAlias = {
	begin(signal: AbortSignal): Promise<{ fromGeneration: number; generation: number } | undefined>;
	finish(generation: number, signal: AbortSignal): Promise<void>;
};

export type GuestSaveInput = SnapshotSaveRequest & {
	sleep?: boolean;
	secrets?: readonly string[];
	grant?: SnapshotGrant;
	captured?: () => void;
	signal?: AbortSignal;
};

export type GuestWakeSession = {
	session: VmSession;
	slot: string;
	image: string;
	grant: SnapshotGrant;
	ledger: GuestWakeLedger;
	wake: SnapshotWakeReport;
	restoredFromMemory: boolean;
	diskReason?: { code: string; field?: string };
	reseeds: boolean;
	writeKey?: SnapshotMemoryKey;
	metrics: GuestWakeMetrics;
	save(input: GuestSaveInput): Promise<SnapshotServiceResult>;
	spawn(launch: Launch, launchId?: string, signal?: AbortSignal): Spawned;
	stop(signal?: AbortSignal): Promise<void>;
};

export type GuestWakeOptions = {
	url: string;
	machine: string;
	planner: string;
	document: string;
	paths: HostSnapshotPaths;
	/** Verified private in-memory folder (tmpfs/ramfs) where memory encryption key files are staged. */
	keysFolder?: string;
	/** Connector state directory (for `guestLaunchPlan` host-path containment checks). */
	connectorBase: string;
	/** Host token directory mirrored into the guest's tmpfs after fencing checks. */
	tokenDirectory: string;
	/** Guest launch ID whose tmpfs folder holds mirrored credentials (defaults to the document slot). */
	launchId?: string;
	cpus: number;
	memoryMiB: number;
	startVm: StartVm;
	signal: AbortSignal;
	/** Sent on the first wake request only (never on refresh). Omit for disk-only 2B-3b wakes. */
	runner?: RestoreCompatibility;
	/** Whether to refresh the storage SAS grant after fetching the base image (omits `runner`). */
	refreshAfterFetch?: boolean;
	/** Extra encryption flags for disk/base stores (e.g. from disk-key staging). */
	storageKeyArgs?: (baseOnly: boolean) => Promise<{ args: string[]; cleanup(): void }>;
	/** Called when the chain's first checkpoint (`ckpt0`, gen 0 → 1) is published. */
	onFirstCheckpoint?: (
		result: { generation: number; snapshot: string; attestation: unknown },
	) => Promise<void> | void;
	/** Called if credential mirroring fails after startup. */
	onCredentialsFailed?: (error: Error) => void;
	/** Called when a sleep save hits `save-too-large`. */
	onSaveTooLarge?: (info: { reason: "save-too-large"; detail: string }) => void;
	log?: GuestWakeLog;
	restoreDeadlineMs?: number;
	fenceTimeoutMs?: number;
	sleepSaveMs?: number;
	/** Injectable seams for unit tests; default to production implementations. */
	requestGrant?: typeof requestSnapshotGrant;
	alias?: GuestWakeAlias;
	runEngine?: typeof runHostSnapshots;
	askHelper?: typeof askImageHelper;
	openEgress?: typeof openEgress;
	askFence?: (signal: AbortSignal) => Promise<PlannerFence>;
	mirror?: typeof mirrorCredentials;
	facts?: MemoryKeyFacts;
	now?: () => number;
	sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
	newLaunchId?: () => string;
};

export function guestSlotId(document: string) {
	return `planner-${createHash("sha256").update(document).digest("hex").slice(0, 48)}`;
}

export function guestHostname(chain: string) {
	return `p${createHash("sha256").update(chain).digest("hex").slice(0, 14)}`;
}

function defaultLaunchId() {
	return `vm-${randomBytes(12).toString("hex")}`;
}

function prepareStaging(cwd: string) {
	try {
		mkdirSync(cwd, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
	}
	let dir = lstatSync(cwd);
	if (
		!dir.isDirectory() || (process.getuid && dir.uid !== process.getuid())
		|| (dir.mode & 0o077) !== 0 || realpathSync(cwd) !== cwd
	) {
		throw new GuestWakeError(
			"snapshot-refused",
			"The pool snapshot staging folder isn't private. Check the pool image.",
		);
	}
}

function commandError(value: unknown) {
	return snapshotObject(snapshotObject(value)?.error);
}

function extractHelperCode(value: unknown): string | undefined {
	let err = commandError(value);
	if (!err) return undefined;
	if (typeof err.helperCode === "string" && err.helperCode) return err.helperCode;
	return typeof err.code === "string" ? err.code : undefined;
}

export function mapMemoryRefusal(
	source: unknown,
	phase: "restore" | "start" | "fence",
): MemoryRefusalCode {
	if (source instanceof VmRefused) {
		if (MEMORY_REFUSAL_SET.has(source.code)) return source.code as MemoryRefusalCode;
		if (source.code === "timeout" || source.code === "guest-unreachable") {
			return "restore-timeout";
		}
		return "restore-failed";
	}
	if (source instanceof ConnectorError && source.code === "planner-fence-timeout") {
		return "restore-timeout";
	}
	if (source instanceof GuestWakeError && MEMORY_REFUSAL_SET.has(source.code)) {
		return source.code as MemoryRefusalCode;
	}
	let code = extractHelperCode(source);
	if (code && MEMORY_REFUSAL_SET.has(code)) return code as MemoryRefusalCode;
	if (code === "memory-missing" || code === "not-mounted") return "not-found";
	if (code === "corrupt") return "digest-mismatch";
	if (code && STORE_ERRORS.has(code)) return "fetch-failed";
	if (phase === "fence" || phase === "start") return "restore-failed";
	return "apply-failed";
}

function isSaveTooLarge(reportValue: unknown) {
	let err = commandError(reportValue);
	if (!err) return false;
	return err.code === "save-too-large" || err.helperCode === "save-too-large";
}

function engineEnv(paths: HostSnapshotPaths, cwd: string, grant: SnapshotGrant) {
	let credentialFile = join(cwd, "store.json");
	let baseCredentialFile = join(cwd, "base-store.json");
	writeOwn(credentialFile, JSON.stringify(grant.credential));
	writeOwn(baseCredentialFile, JSON.stringify(grant.base.credential));
	return {
		storeUrl: grant.url,
		credentialFile,
		baseStoreUrl: grant.base.url,
		baseCredentialFile,
		imageDir: paths.images,
		baseCacheDir: paths.baseCache,
		mountHelper: paths.helper,
		helperImageDir: paths.images,
		helperSlotDir: paths.slotsDirectory,
		chain: grant.chain,
	};
}

async function stopVmWithRetry(
	session: Pick<VmSession, "stop">,
	sleep: (ms: number, signal: AbortSignal) => Promise<void>,
	signal?: AbortSignal,
) {
	let lastError: unknown;
	for (let attempt = 0; attempt < STOP_BUSY_ATTEMPTS; attempt++) {
		try {
			await session.stop(signal ?? AbortSignal.timeout(60_000));
			return;
		} catch (error) {
			lastError = error;
			let busy = error instanceof VmRefused && error.code === "busy";
			if (!busy || attempt + 1 >= STOP_BUSY_ATTEMPTS) throw error;
			await sleep(STOP_BUSY_WAIT_MS, new AbortController().signal).catch(() => {});
		}
	}
	throw lastError;
}

async function readLinuxClockSkewMs(
	session: VmSession,
	timeoutMs: number,
	log?: GuestWakeLog,
): Promise<number | undefined> {
	if (!session.agent || timeoutMs <= 0) return undefined;
	try {
		let raw = await session.agent.execute("guest-get-time", undefined, {
			timeoutMs: Math.min(timeoutMs, 5_000),
		});
		if (typeof raw !== "number" && typeof raw !== "bigint") return undefined;
		let guestNs = typeof raw === "bigint" ? raw : BigInt(Math.trunc(raw));
		let hostNs = BigInt(Date.now()) * 1_000_000n;
		let diff = guestNs > hostNs ? guestNs - hostNs : hostNs - guestNs;
		let skewMs = Number(diff / 1_000_000n);
		if (diff > CLOCK_SKEW_LOG_NS) {
			log?.say(`Guest VM clock skew after memory restore: ${skewMs} ms.`);
		}
		return skewMs;
	} catch {
		return undefined;
	}
}

export type GuestSaveContext = {
	paths: HostSnapshotPaths;
	cwd: string;
	slot: string;
	image: string;
	grant: SnapshotGrant;
	ledger: GuestWakeLedger;
	reseeds: boolean;
	writeKey?: SnapshotMemoryKey;
	keysFolder?: string;
	session: VmSession;
	metrics: GuestWakeMetrics;
	sleepSaveMs: number;
	runEngine: typeof runHostSnapshots;
	storageKeyArgs?: (baseOnly: boolean) => Promise<{ args: string[]; cleanup(): void }>;
	facts: MemoryKeyFacts;
	sleep: (ms: number, signal: AbortSignal) => Promise<void>;
	log?: GuestWakeLog;
	onSaveTooLarge?: (info: { reason: "save-too-large"; detail: string }) => void;
};

export async function guestSave(
	context: GuestSaveContext,
	input: GuestSaveInput,
): Promise<SnapshotServiceResult> {
	let grant = input.grant ?? context.grant;
	let ledger = context.ledger;
	if (ledger.chain !== grant.chain || ledger.base !== grant.base.id) {
		return { saved: false, reason: "snapshot-conflict" };
	}
	let secretValues = [
		...(input.secrets ?? []),
		...(context.session.secrets ?? []),
	];
	if (secretValues.some(value => value && Buffer.byteLength(value) < SCANNED_BYTES)) {
		return { saved: false, reason: "save-failed" };
	}
	let isSleep = input.sleep === true;
	let withMemory = isSleep && context.reseeds && context.writeKey !== undefined
		&& verifyMemoryKeyHost(context.keysFolder, context.facts);
	let deadlineMs = isSleep
		? Math.max(SLEEP_SAVE_MIN_MS, context.sleepSaveMs)
		: 9 * 60_000;
	let deadline = AbortSignal.timeout(deadlineMs);
	let signal = input.signal ? AbortSignal.any([input.signal, deadline]) : deadline;
	let env = engineEnv(context.paths, context.cwd, grant);
	let secretsFile = join(context.cwd, "scan.json");
	let worktree = join(context.paths.slotsDirectory, `${context.slot}.root`);
	let storageKeys: { args: string[]; cleanup(): void } | undefined;
	try {
		storageKeys = context.storageKeyArgs ? await context.storageKeyArgs(false) : undefined;
		writeOwn(
			secretsFile,
			JSON.stringify({
				values: [
					...new Set([
						...secretValues,
						grant.credential.sas,
						grant.base.credential.sas,
					].filter(Boolean)),
				],
			}),
		);
		let invoke = (memoryArgs: string[]) =>
			context.runEngine({
				engine: context.paths.engine,
				cwd: context.cwd,
				signal,
				...(input.captured ? { captured: input.captured } : {}),
				env,
				args: [
					"host",
					"save",
					"--worktree",
					worktree,
					"--image",
					context.image,
					"--base",
					grant.base.contentId,
					"--helper-base-id",
					grant.base.id,
					"--head-must-be",
					String(ledger.generation),
					...(ledger.generation === 0 ? ["--new-chain"] : []),
					"--turn",
					input.turn,
					"--scan-secrets-file",
					secretsFile,
					...(storageKeys?.args ?? []),
					...memoryArgs,
					"--json",
					...(input.captured ? ["--json-events"] : []),
				],
			});

		let response: Awaited<ReturnType<typeof runHostSnapshots>>;
		try {
			response = withMemory
				? await withMemoryKeyFile(
					context.keysFolder,
					context.writeKey!,
					context.facts,
					keyFile =>
						invoke([
							"--sleep",
							"--memory-encryption-key-file",
							keyFile,
							"--memory-snapshot",
							context.writeKey!.snapshotId,
						]),
				)
				: await invoke([]);
		} catch (error) {
			if (isSleep) {
				await stopVmWithRetry(context.session, context.sleep).catch(() => {});
			}
			let timedOut = deadline.aborted && !input.signal?.aborted;
			return {
				saved: false,
				reason: timedOut ? "save-timed-out" : "save-failed",
				...(error instanceof Error ? { message: error.message } : {}),
			};
		}

		let report = snapshotObject(response.value);
		let failure = commandError(report);
		if (response.code !== 0 || report?.saved !== true) {
			let tooLarge = isSleep && isSaveTooLarge(report);
			if (tooLarge) {
				context.metrics.saveTooLargeCount++;
				let detail = typeof failure?.message === "string"
					? failure.message
					: "The sleep memory checkpoint exceeded the save budget.";
				context.log?.say(`Guest VM sleep save skipped (save-too-large): ${detail}`);
				context.onSaveTooLarge?.({ reason: "save-too-large", detail });
			}
			if (isSleep) {
				await stopVmWithRetry(context.session, context.sleep).catch(() => {});
			}
			let code = failure?.code;
			let reason = tooLarge
				? "save-too-large"
				: code === "secret-in-diff"
				? "credential-in-image"
				: typeof code === "string" && STORE_ERRORS.has(code)
				? "store-unavailable"
				: code === "chain-conflict"
				? failure?.conflict === "head-missing" ? "head-missing" : "head-advanced"
				: code === "image-over-limit" || code === "image-too-large"
				? "image-too-large"
				: code === "checkpoint-timeout" || code === "busy" || code === "not-mounted"
				? "checkpoint-failed"
				: "save-failed";
			return { saved: false, reason };
		}
		if (report.unchanged === true) {
			if (isSleep) await stopVmWithRetry(context.session, context.sleep).catch(() => {});
			return { saved: false, reason: "save-unchanged" };
		}
		let { generation, snapshotId, attestation } = report;
		if (
			generation !== ledger.generation + 1 || typeof snapshotId !== "string"
			|| !SNAPSHOT_ID.test(snapshotId) || !snapshotObject(attestation)
		) {
			if (isSleep) await stopVmWithRetry(context.session, context.sleep).catch(() => {});
			return { saved: false, reason: "save-failed" };
		}
		let savedMemory: SnapshotSavedMemory | undefined;
		if (withMemory) {
			let memoryReport = snapshotObject(report.memory);
			if (
				!memoryReport || memoryReport.snapshotId !== context.writeKey!.snapshotId
				|| typeof memoryReport.keyId !== "string" || !MEMORY_KEY_ID.test(memoryReport.keyId)
			) {
				await stopVmWithRetry(context.session, context.sleep).catch(() => {});
				return { saved: false, reason: "save-failed" };
			}
			savedMemory = {
				reseeds: true,
				keyVersion: context.writeKey!.version,
				snapshotId: memoryReport.snapshotId,
				keyId: memoryReport.keyId,
			};
		} else if (isSleep) {
			await stopVmWithRetry(context.session, context.sleep);
		}
		context.ledger = { ...ledger, generation, turn: input.turn };
		return {
			saved: true,
			generation,
			snapshot: snapshotId,
			attestation,
			...(savedMemory ? { memory: savedMemory } : {}),
		};
	} finally {
		storageKeys?.cleanup();
		for (let file of [env.credentialFile, env.baseCredentialFile, secretsFile]) {
			rmSync(file, { force: true });
		}
	}
}

export async function guestWake(
	options: GuestWakeOptions,
): Promise<GuestWakeSession | { kind: "legacy" }> {
	let requestGrant = options.requestGrant ?? requestSnapshotGrant;
	let runEngine = options.runEngine ?? runHostSnapshots;
	let askHelper = options.askHelper ?? askImageHelper;
	let openVmEgress = options.openEgress ?? openEgress;
	let askFence = options.askFence
		?? (signal => askPlannerFence(options.url, options.machine, options.document, signal));
	let mirror = options.mirror ?? mirrorCredentials;
	let alias = options.alias ?? snapshotAlias(options.url, options.machine, options.planner);
	let facts = options.facts ?? HOST_MEMORY_KEY_FACTS;
	let now = options.now ?? (() => performance.now());
	let sleep = options.sleep ?? delay;
	let newLaunchId = options.newLaunchId ?? defaultLaunchId;
	let restoreDeadlineMs = options.restoreDeadlineMs ?? RESTORE_DEADLINE_MS;
	let fenceTimeoutMs = options.fenceTimeoutMs ?? FENCE_TIMEOUT_MS;
	let sleepSaveMs = options.sleepSaveMs ?? SLEEP_SAVE_MS;

	let slot = guestSlotId(options.document);
	let credentialLaunchId = options.launchId ?? slot;
	let cwd = join(options.paths.staging, slot);
	let image = join(options.paths.images, `${slot}.img`);
	let memoryDir = join(options.paths.images, `${slot}.memory`);
	let metrics: GuestWakeMetrics = { saveTooLargeCount: 0 };

	prepareStaging(cwd);

	let staleRestarts = 0;
	let memoryAttempted = false;
	let forceDiskAttach = false;
	for (;;) {
		options.signal.throwIfAborted();
		let firstResult: SnapshotGrantResult = await requestGrant(
			options.url,
			options.machine,
			options.planner,
			options.document,
			options.signal,
			!memoryAttempted && options.runner ? { runner: options.runner } : undefined,
		);
		if (firstResult.kind === "legacy") return { kind: "legacy" };
		if (firstResult.kind === "pending") {
			throw new GuestWakeError(
				firstResult.reason,
				`Snapshot wake pending (${firstResult.reason}).`,
			);
		}
		let grant = firstResult.grant;
		let writeKey = grant.memory?.writeKey;

		let env = engineEnv(options.paths, cwd, grant);
		let baseRecordFile = join(cwd, "base-record.json");
		let recordFile = join(cwd, "record.json");
		let baseImage = join(options.paths.images, `${grant.base.id}.img`);
		let sameBase = [
			"--expect-base",
			grant.base.contentId,
			"--expect-raw-sha256",
			grant.base.rawSha256,
			"--expect-compact-sha256",
			grant.base.compactSha256,
		];

		let runWithStorageKeys = async (
			args: string[],
			baseOnly: boolean,
			useSignal = options.signal,
		) => {
			let keys = options.storageKeyArgs ? await options.storageKeyArgs(baseOnly) : undefined;
			try {
				return await runEngine({
					engine: options.paths.engine,
					cwd,
					args: [...args, ...(keys?.args ?? []), "--json"],
					signal: useSignal,
					env,
				});
			} finally {
				keys?.cleanup();
			}
		};

		try {
			let fetched = await runWithStorageKeys([
				"host",
				"fetch",
				grant.base.contentId,
				"--expect-raw-sha256",
				grant.base.rawSha256,
				"--expect-compact-sha256",
				grant.base.compactSha256,
				"--output",
				baseImage,
			], true);
			if (fetched.code !== 0 || !snapshotObject(fetched.value)) {
				throw new GuestWakeError(
					plainCode(commandError(fetched.value)?.code),
					"Couldn't fetch the Planner's base image.",
				);
			}

			if (options.refreshAfterFetch) {
				// Refresh omits `runner` so Chopin never re-consumes the memory image or rotates writeKey.
				let refreshed = await requestGrant(
					options.url,
					options.machine,
					options.planner,
					options.document,
					options.signal,
				);
				if (refreshed.kind !== "image") {
					throw new GuestWakeError(
						"snapshot-refused",
						"Chopin stopped authorizing the image while its base was fetched.",
					);
				}
				let next = refreshed.grant;
				if (
					next.chain !== grant.chain || next.generation !== grant.generation
					|| next.base.id !== grant.base.id || next.base.contentId !== grant.base.contentId
					|| next.base.rawSha256 !== grant.base.rawSha256
					|| next.base.compactSha256 !== grant.base.compactSha256
				) {
					throw new GuestWakeError(
						"snapshot-conflict",
						"The document's snapshot chain changed while its base was fetched.",
					);
				}
				grant = {
					...next,
					...(grant.memory ? { memory: grant.memory } : {}),
					...(grant.memory?.resume === "memory"
						? { record: grant.record, recordExpiresAt: grant.recordExpiresAt }
						: {}),
				};
				env = engineEnv(options.paths, cwd, grant);
			}

			writeOwn(baseRecordFile, JSON.stringify(grant.base.record));
			await askHelper(
				options.paths.helper,
				{ op: "adopt-base", baseId: grant.base.id, record: grant.base.record },
				options.signal,
				grant.recordExpiresAt,
			);

			let diskReason: { code: string; field?: string } | undefined = grant.memory?.resume === "disk"
				? grant.memory.reason
				: undefined;
			let tryMemory = grant.generation > 0 && grant.memory?.resume === "memory";
			let memoryRefusal: MemoryRefusalCode | undefined;

			let requestDiskFallback = async (
				triedGeneration: number,
				code: MemoryRefusalCode,
			): Promise<"stale" | SnapshotGrant> => {
				let answer: SnapshotGrantResult;
				try {
					answer = await requestGrant(
						options.url,
						options.machine,
						options.planner,
						options.document,
						options.signal,
						{
							...(options.runner ? { runner: options.runner } : {}),
							memoryRefused: { generation: triedGeneration, code },
						},
					);
				} catch (error) {
					if (error instanceof ConnectorError && error.code === "snapshot-generation-stale") {
						return "stale";
					}
					throw error;
				}
				if (answer.kind !== "image") {
					throw new GuestWakeError(
						"snapshot-refused",
						"Chopin refused the disk fallback grant after a memory restore refusal.",
					);
				}
				if (answer.grant.generation !== triedGeneration || answer.grant.chain !== grant.chain) {
					throw new GuestWakeError(
						"snapshot-conflict",
						"Chopin returned a different generation on disk fallback.",
					);
				}
				writeKey = answer.grant.memory?.writeKey ?? writeKey;
				diskReason = answer.grant.memory?.resume === "disk"
					? answer.grant.memory.reason
					: { code: "consumed" };
				return answer.grant;
			};

			let attachDiskOnly = async (diskGrant: SnapshotGrant, force = false) => {
				env = engineEnv(options.paths, cwd, diskGrant);
				writeOwn(recordFile, JSON.stringify(diskGrant.record));
				if (diskGrant.generation === 0) {
					let copied = await runWithStorageKeys([
						"host",
						"fetch",
						diskGrant.base.contentId,
						"--expect-raw-sha256",
						diskGrant.base.rawSha256,
						"--expect-compact-sha256",
						diskGrant.base.compactSha256,
						"--output",
						image,
					], true);
					if (copied.code !== 0 || !snapshotObject(copied.value)) {
						throw new GuestWakeError(
							plainCode(commandError(copied.value)?.code),
							"Couldn't build the Planner's initial disk image.",
						);
					}
					await askHelper(
						options.paths.helper,
						{ op: "attach-disk", imageId: slot, generation: 0, record: diskGrant.record },
						options.signal,
						diskGrant.recordExpiresAt,
					);
					return { recorded: 0, skipped: undefined as number | undefined };
				}
				let selection = [
					"host",
					"restore",
					"--attach-disk",
					"--image",
					image,
					"--generation",
					String(diskGrant.generation),
					...(force ? ["--force"] : []),
					"--expect",
					recordFile,
					"--expect-generation",
					String(diskGrant.generation),
					...sameBase,
				];
				let restored = await runWithStorageKeys(
					[...selection, "--head-must-be", String(diskGrant.generation)],
					false,
				);
				let failure = commandError(restored.value);
				let recorded = diskGrant.generation;
				let skipped: number | undefined;
				if (
					restored.code !== 0 && failure?.code === "chain-conflict"
					&& failure.conflict === "head-advanced"
					&& failure.headGeneration === diskGrant.generation + 1
				) {
					let begin = await alias.begin(options.signal);
					if (
						!begin || begin.fromGeneration !== diskGrant.generation
						|| begin.generation !== diskGrant.generation + 2
					) {
						throw new GuestWakeError("snapshot-conflict", "Couldn't begin the restore alias.");
					}
					restored = await runWithStorageKeys(
						[
							...selection,
							"--head-must-be",
							String(diskGrant.generation + 1),
							"--skip-unacknowledged",
						],
						false,
					);
					let answer = snapshotObject(restored.value);
					if (
						restored.code === 0 && answer?.generation === begin.generation
						&& answer.skippedUnacknowledged === diskGrant.generation + 1
					) {
						await alias.finish(begin.generation, options.signal);
						recorded = begin.generation;
						skipped = diskGrant.generation + 1;
					} else {
						throw new GuestWakeError(
							plainCode(commandError(restored.value)?.code),
							"Couldn't complete the restore alias for the guest disk.",
						);
					}
				}
				let answer = snapshotObject(restored.value);
				if (
					restored.code !== 0 || !answer || answer.chain !== diskGrant.chain
					|| answer.generation !== recorded
				) {
					throw new GuestWakeError(
						plainCode(commandError(restored.value)?.code),
						"Couldn't restore and attach the Planner's disk image.",
					);
				}
				return { recorded, skipped };
			};

			let finishFencedSession = async (params: {
				session: VmSession;
				vmLaunchId: string;
				launcher: GuestLauncher;
				activeGrant: SnapshotGrant;
				ledger: GuestWakeLedger;
				restoredFromMemory: boolean;
				reseeds: boolean;
				skipped?: number;
			}): Promise<"memory-fence-timeout" | GuestWakeSession> => {
				let { session, vmLaunchId, launcher, activeGrant, restoredFromMemory, reseeds, skipped } =
					params;
				let mirrorStop: { stop(): Promise<void> } | undefined;
				let mirrorAbort = new AbortController();
				let mirrorError: Error | undefined;
				let ready = false;
				let wakeSignal = AbortSignal.any([options.signal, mirrorAbort.signal]);
				let context: GuestSaveContext = {
					paths: options.paths,
					cwd,
					slot,
					image,
					grant: activeGrant,
					ledger: params.ledger,
					reseeds,
					writeKey,
					keysFolder: options.keysFolder,
					session,
					metrics,
					sleepSaveMs,
					runEngine,
					storageKeyArgs: options.storageKeyArgs,
					facts,
					sleep,
					log: options.log,
					onSaveTooLarge: options.onSaveTooLarge,
				};
				try {
					if (!restoredFromMemory && activeGrant.generation === 0) {
						await launcher.identity(activeGrant.chain, guestHostname(activeGrant.chain));
						let ckpt0 = await guestSave(context, {
							session: "initial",
							turn: "initial-0",
							kind: "turn",
							sleep: false,
							secrets: [],
							signal: options.signal,
						});
						if (!ckpt0.saved) {
							throw new GuestWakeError(
								ckpt0.reason,
								`Couldn't take the chain's initial checkpoint (${ckpt0.reason}).`,
							);
						}
						await options.onFirstCheckpoint?.({
							generation: ckpt0.generation,
							snapshot: ckpt0.snapshot,
							attestation: ckpt0.attestation,
						});
					}

					mirrorStop = await mirror({
						folder: options.tokenDirectory,
						launch: credentialLaunchId,
						launcher,
						failed: error => {
							mirrorError ??= error;
							if (!mirrorAbort.signal.aborted) mirrorAbort.abort(error);
							options.onCredentialsFailed?.(error);
							if (ready) {
								background(
									"stop guest VM after credential mirror failure",
									stopVmWithRetry(session, sleep).catch(() => {}),
								);
							}
						},
					});

					if (mirrorError) throw mirrorError;

					try {
						await awaitPlannerFence({
							ask: askFence,
							until: now() + fenceTimeoutMs,
							signal: wakeSignal,
							now,
							sleep,
						});
					} catch (error) {
						if (mirrorError) throw mirrorError;
						if (
							restoredFromMemory && error instanceof ConnectorError
							&& error.code === "planner-fence-timeout"
						) {
							await mirrorStop.stop().catch(() => {});
							launcher.close();
							await stopVmWithRetry(session, sleep);
							return "memory-fence-timeout";
						}
						throw error;
					}

					if (mirrorError) throw mirrorError;

					await openVmEgress(options.paths.helper, slot, vmLaunchId, wakeSignal);

					if (mirrorError) throw mirrorError;
					ready = true;

					let wakeReport: SnapshotWakeReport = activeGrant.generation === 0
						? { restored: "base" }
						: {
							restored: "generation",
							generation: context.ledger.generation,
							...(activeGrant.turn ? { turn: activeGrant.turn } : {}),
							...(skipped === undefined
								? {}
								: { skippedUnacknowledged: { generation: skipped } }),
						};

					return {
						session,
						slot,
						image,
						grant: activeGrant,
						get ledger() {
							return context.ledger;
						},
						wake: wakeReport,
						restoredFromMemory,
						...(restoredFromMemory || !diskReason ? {} : { diskReason }),
						reseeds,
						...(writeKey ? { writeKey } : {}),
						metrics,
						save: saveInput => guestSave(context, saveInput),
						spawn: (launch, launchId = credentialLaunchId, spawnSignal) => {
							let plan = guestLaunchPlan(launch, {
								launchId,
								base: options.connectorBase,
								tokens: options.tokenDirectory,
							});
							let proxyEnv: Record<string, string> = {
								HTTP_PROXY: session.proxy,
								HTTPS_PROXY: session.proxy,
								ALL_PROXY: session.proxy,
								http_proxy: session.proxy,
								https_proxy: session.proxy,
								all_proxy: session.proxy,
								NO_PROXY: GUEST_NO_PROXY,
								no_proxy: GUEST_NO_PROXY,
							};
							let files = launchId === credentialLaunchId
								? undefined
								: Object.fromEntries(readCredentials(options.tokenDirectory));
							let spawned = spawnInGuest(
								session,
								launchId,
								{
									argv: plan.argv,
									env: { ...plan.env, ...proxyEnv },
									cwd: plan.cwd,
									stdin: launch.stdin,
									...(files ? { files } : {}),
								},
								spawnSignal,
							);
							spawned.on("error", () => {
								background(
									"stop guest VM after lost launch or unconfirmed settle",
									stopVmWithRetry(session, sleep).catch(() => {}),
								);
							});
							return spawned;
						},
						async stop(stopSignal?: AbortSignal) {
							await mirrorStop?.stop().catch(() => {});
							launcher.close();
							await stopVmWithRetry(session, sleep, stopSignal);
						},
					};
				} catch (error) {
					await mirrorStop?.stop().catch(() => {});
					launcher.close();
					await stopVmWithRetry(session, sleep).catch(() => {});
					throw error;
				}
			};

			// Memory path: attempted at most once per wake.
			if (tryMemory && !memoryAttempted && grant.memory?.resume === "memory") {
				memoryAttempted = true;
				let memoryKey = grant.memory.key;
				let attachOk = false;
				let restoreStartedAt = now();
				let deadline = AbortSignal.timeout(restoreDeadlineMs);
				let restoreSignal = AbortSignal.any([options.signal, deadline]);
				if (grant.recordExpiresAt <= Date.now()) {
					memoryRefusal = "restore-timeout";
				} else if (!verifyMemoryKeyHost(options.keysFolder, facts)) {
					memoryRefusal = "state-unavailable";
				} else {
					writeOwn(recordFile, JSON.stringify(grant.record));
					rmSync(memoryDir, { recursive: true, force: true });
					try {
						let restored = await withMemoryKeyFile(
							options.keysFolder,
							memoryKey,
							facts,
							keyFile =>
								runWithStorageKeys(
									[
										"host",
										"restore",
										"--attach-disk",
										"--image",
										image,
										"--generation",
										String(grant.generation),
										"--expect",
										recordFile,
										"--expect-generation",
										String(grant.generation),
										"--head-must-be",
										String(grant.generation),
										...sameBase,
										"--memory-into",
										memoryDir,
										"--memory-encryption-key-file",
										keyFile,
										"--memory-snapshot",
										memoryKey.snapshotId,
									],
									false,
									restoreSignal,
								),
						);
						let answer = snapshotObject(restored.value);
						let attachedDisk = snapshotObject(answer?.attachedDisk);
						let memoryReport = snapshotObject(answer?.memory);
						if (
							restored.code === 0 && answer?.chain === grant.chain
							&& answer.generation === grant.generation
							&& attachedDisk?.resumesFromMemory === true
							&& memoryReport?.snapshotId === memoryKey.snapshotId
						) {
							attachOk = true;
						} else {
							memoryRefusal = deadline.aborted && !options.signal.aborted
								? "restore-timeout"
								: mapMemoryRefusal(restored.value, "restore");
						}
					} catch (error) {
						if (options.signal.aborted) throw error;
						memoryRefusal = deadline.aborted && !options.signal.aborted
							? "restore-timeout"
							: mapMemoryRefusal(error, "restore");
					} finally {
						// Always remove the unpacked folder once attach-disk returns (copied into helper or failed).
						rmSync(memoryDir, { recursive: true, force: true });
					}
				}

				if (attachOk) {
					let session: VmSession | undefined;
					let launcher: GuestLauncher | undefined;
					let memLaunchId = newLaunchId();
					try {
						session = await options.startVm(
							options.paths.helper,
							{
								imageId: slot,
								cpus: options.cpus,
								memoryMiB: options.memoryMiB,
								tap: true,
								launchId: memLaunchId,
								fenced: true,
							},
							restoreSignal,
						);
						if (!session.restored) {
							throw new GuestWakeError("restore-failed", "The VM did not resume from memory.");
						}
						launcher = await session.connectLauncher(restoreSignal);
						let hello = await withAbort(launcher.hello(), restoreSignal, () => launcher?.close());
						if (deadline.aborted || now() - restoreStartedAt > restoreDeadlineMs) {
							throw new GuestWakeError("restore-timeout", "The restored VM answered too late.");
						}
						if (!hello.reseeds) {
							throw new GuestWakeError(
								"restore-failed",
								"The restored guest does not reseed its random generator.",
							);
						}
						let remainingMs = restoreDeadlineMs - (now() - restoreStartedAt);
						metrics.clockSkewMs = await readLinuxClockSkewMs(session, remainingMs, options.log);
					} catch (error) {
						launcher?.close();
						if (session) await stopVmWithRetry(session, sleep);
						if (options.signal.aborted) throw error;
						memoryRefusal = deadline.aborted && !options.signal.aborted
							? "restore-timeout"
							: mapMemoryRefusal(error, "start");
						session = undefined;
						launcher = undefined;
					}

					if (session && launcher) {
						let finished = await finishFencedSession({
							session,
							vmLaunchId: memLaunchId,
							launcher,
							activeGrant: grant,
							ledger: {
								document: options.document,
								chain: grant.chain,
								base: grant.base.id,
								attached: grant.generation,
								generation: grant.generation,
								...(grant.turn ? { turn: grant.turn } : {}),
							},
							restoredFromMemory: true,
							reseeds: true,
						});
						if (finished !== "memory-fence-timeout") return finished;
						memoryRefusal = "restore-timeout";
					}

					// Detach the VM disk record before falling back to a fresh disk-only attach-disk.
					await askHelper(
						options.paths.helper,
						{ op: "detach", imageId: slot },
						options.signal,
					);
					rmSync(image, { force: true });
					forceDiskAttach = true;
				}

				// Fallback to disk-only via Chopin's `memoryRefused` grant (never attempt memory twice).
				let fallback = await requestDiskFallback(
					grant.generation,
					memoryRefusal ?? "restore-failed",
				);
				if (fallback === "stale") {
					if (++staleRestarts > 1) {
						throw new GuestWakeError(
							"snapshot-conflict",
							"The document's generation kept advancing during disk fallback.",
						);
					}
					continue;
				}
				grant = fallback;
			}

			// Disk-only cold boot path (gen 0, disk-only decision, or after memory fallback).
			let { recorded, skipped } = await attachDiskOnly(grant, forceDiskAttach);
			let session: VmSession | undefined;
			let launcher: GuestLauncher | undefined;
			let diskLaunchId = newLaunchId();
			let handedToFinish = false;
			try {
				session = await options.startVm(
					options.paths.helper,
					{
						imageId: slot,
						cpus: options.cpus,
						memoryMiB: options.memoryMiB,
						tap: true,
						launchId: diskLaunchId,
						fenced: true,
						memory: false,
					},
					options.signal,
				);
				launcher = await session.connectLauncher(options.signal);
				let hello = await withAbort(launcher.hello(), options.signal, () => launcher?.close());
				handedToFinish = true;
				let finished = await finishFencedSession({
					session,
					vmLaunchId: diskLaunchId,
					launcher,
					activeGrant: grant,
					ledger: {
						document: options.document,
						chain: grant.chain,
						base: grant.base.id,
						attached: grant.generation,
						generation: recorded,
						...(grant.turn ? { turn: grant.turn } : {}),
					},
					restoredFromMemory: false,
					reseeds: hello.reseeds,
					skipped,
				});
				if (finished === "memory-fence-timeout") {
					throw new ConnectorError(
						"planner-fence-timeout",
						"Chopin didn't let the Planner's machine reach the network in time.",
					);
				}
				return finished;
			} catch (error) {
				if (!handedToFinish) {
					launcher?.close();
					if (session) await stopVmWithRetry(session, sleep).catch(() => {});
				}
				throw error;
			}
		} finally {
			rmSync(memoryDir, { recursive: true, force: true });
			for (let file of [env.credentialFile, env.baseCredentialFile, baseRecordFile, recordFile]) {
				rmSync(file, { force: true });
			}
		}
	}
}
