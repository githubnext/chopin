import { terminalSafe } from "@chopin/protocol/terminal-safe";
import { createHash } from "node:crypto";
import {
	constants,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statfsSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { background, later } from "./background";
import type { PoolImage } from "./config";
import { signalProcessGroup } from "./processes";
import type { SnapshotGrant } from "./snapshot-grant";
import { readSnapshotJson, snapshotObject } from "./snapshot-json";
import { redacted, SHOWN_CHARS } from "./terminal-text";

const REPORT_BYTES = 256 * 1024;
export const STDERR_TAIL_BYTES = 16 * 1024;
const STDERR_DRAIN_GRACE_MS = 200;
const EXIT_GRACE_MS = 15_000;

const URL_QUERY_SECRET =
	/([?&](?:sig|signature|se|sp|skoid|sktid|ske|sks|skv|skt|sdd|token|access_token|auth|key|apikey|api_key|x-amz-signature|x-amz-security-token|x-amz-credential|x-goog-signature|x-goog-credential)=)[^&\s"'<>]+/gi;
const SAS_SIG_PARAM = /(\bsig=)[^&\s"'<>]+/gi;
const AUTH_HEADER_SECRET =
	/\b((?:SharedAccessSignature|SharedKey|SharedKeyLite|Basic)\s+)[^\s"',;]+/gi;

export type HostSnapshotPaths = {
	engine: string;
	helper: string;
	images: string;
	baseCache: string;
	staging: string;
	slotsDirectory: string;
	exportsDirectory: string;
	/**
	 * The private folder in memory the connector hands the engine Chopin's keys in
	 * (`snapshotKeyFolder`), if this machine has one: sealed saved files are refused without it.
	 */
	keys?: string;
};

/** What the connector reads of this machine's files to decide who could have placed them. */
export type PathFacts = {
	lstat(path: string): {
		uid: number;
		mode: number;
		isFile(): boolean;
		isDirectory(): boolean;
		isSocket(): boolean;
	};
	realpath(path: string): string;
	/** The type of the filesystem `path` is on (`statfs`'s magic number). */
	statfs(path: string): { type: number };
	/** The machine's swap areas, as `/proc/swaps` lists them under its heading. */
	swaps(): string;
	/** Where the kernel sends a core dump (`/proc/sys/kernel/core_pattern`). */
	corePattern(): string;
	/** This process's resource limits, as `/proc/self/limits` lists them. */
	limits(): string;
	/** The connector's own user. */
	uid: number;
};

export const HOST_FACTS: PathFacts = {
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

/**
 * Local filesystems whose owners and modes are the whole of who may change a file: ext4, XFS,
 * Btrfs and tmpfs. Their access lists can't grant a group or another user more than the mode's
 * group and other bits, and only a file's owner or root can change its owner, mode or access list.
 */
const POSIX_FILESYSTEMS = new Set([0xef53, 0x58465342, 0x9123683e, 0x01021994]);

function posixFilesystem(path: string, facts: PathFacts) {
	return POSIX_FILESYSTEMS.has(facts.statfs(path).type);
}

/** tmpfs and ramfs, whose files live in memory and never reach a disk. */
const MEMORY_FILESYSTEMS = new Set([0x01021994, 0x858458f6]);

/**
 * Whether `folder` is a private folder in memory: a real folder, not reached through a link, that only
 * the connector's own user may enter (its own, 0700), on tmpfs or ramfs, so a key written there never
 * reaches a disk; and every folder above it is root's or the connector's own, writable by no one else
 * unless sticky, so nobody else can put another folder in its place between the check and a key's
 * use.
 */
export function privateMemoryFolder(folder: string | undefined, facts = HOST_FACTS) {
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

/**
 * Whether this machine has no swap on, as `/proc/swaps` lists none under its heading: then nothing in
 * memory, a key file on tmpfs or a key in a process, is ever written to a disk. Not where it can't
 * be read.
 */
export function swapOff(facts = HOST_FACTS) {
	try {
		return facts.swaps().split("\n").slice(1).every(line => !line.trim());
	} catch {
		return false;
	}
}

/**
 * Whether this machine passes the preflight for Chopin's keys now, as each request says it
 * (`CONNECTOR_SNAPSHOT_KEYS_HEADER`): read anew each time from swap and the key folder, and from the
 * engine's own help, once that ran to its end (`engineReadsKeyFiles`, asked in the background where
 * it wasn't yet), and from where core dumps go. A preflight at that moment, not a promise for later:
 * the pool image keeps swap off and core dumps in a file its service's `LimitCORE=0` stops, and each
 * command checks again.
 */
export function keysInMemory(paths: HostSnapshotPaths | undefined, facts = HOST_FACTS) {
	if (!paths?.keys) return false;
	if (!keyFileAnswers.has(paths.engine)) {
		background(
			"ask the snapshot engine whether it reads key files",
			engineReadsKeyFiles(paths.engine),
		);
	}
	return keyFileAnswers.get(paths.engine) === true && swapOff(facts) && coreDumpsOff(facts)
		&& privateMemoryFolder(paths.keys, facts);
}

/**
 * Whether no core dump of this process, or of what it starts, can be kept: its core file limit is 0,
 * soft and hard (as the service unit's `LimitCORE=0` sets both), so neither it nor anything it starts
 * can raise it, and the kernel writes core dumps to a file, which that limit stops, not to a program,
 * which the kernel hands them to whatever the limit (core(5)). Not where either can't be read.
 */
export function coreDumpsOff(facts = HOST_FACTS) {
	try {
		if (facts.corePattern().trimStart().startsWith("|")) return false;
		let line = facts.limits().split("\n").find(found => found.startsWith("Max core file size"));
		let [soft, hard] = line?.slice("Max core file size".length).trim().split(/\s+/) ?? [];
		return soft === "0" && hard === "0";
	} catch {
		return false;
	}
}

/**
 * The folder the connector whose state is in `stateFolder` hands the snapshot engine Chopin's keys in:
 * `chopin-snapshot-keys-ID` in its user's runtime folder (`XDG_RUNTIME_DIR`, in memory for a user's
 * systemd service, as a pool machine's connector runs), ID from `stateFolder`, so each connector of a
 * user has its own. Made 0700 where it isn't there, and emptied of the key folders this connector,
 * stopped part way, left behind. None where it isn't a private folder in memory, and then sealed saved
 * files are refused, never keyed on a disk.
 */
export function snapshotKeyFolder(env: NodeJS.ProcessEnv, stateFolder: string): string | undefined {
	let runtime = env.XDG_RUNTIME_DIR;
	if (!runtime || !isAbsolute(runtime)) return undefined;
	let id = createHash("sha256").update(resolve(stateFolder)).digest("hex").slice(0, 12);
	let folder = join(runtime, `chopin-snapshot-keys-${id}`);
	try {
		mkdirSync(folder, { mode: 0o700 });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EEXIST") return undefined;
	}
	if (!privateMemoryFolder(folder)) return undefined;
	for (let name of readdirSync(folder)) {
		if (name.startsWith("key-")) rmSync(join(folder, name), { recursive: true, force: true });
	}
	return folder;
}

/** Only root can change `path` and every folder above it, each on a POSIX filesystem. */
function rootsOnly(path: string, facts: PathFacts) {
	for (let folder = path;; folder = dirname(folder)) {
		let entry = facts.lstat(folder);
		if (
			!entry.isDirectory() || entry.uid !== 0 || (entry.mode & 0o022) !== 0
			|| !posixFilesystem(folder, facts)
		) return false;
		if (dirname(folder) === folder) return true;
	}
}

/**
 * Whether `helper`, the image helper's socket `chopin init` was given, is one only root could have
 * placed: a socket root owns that only root and its group can open, at its real path, in folders only root can
 * change, on a POSIX filesystem. Pairing, the helper key's registration and guest machines' stops
 * all trust what answers there, and config.json, where the path is saved, is the pool user's.
 */
export function trustedHelper(helper: string, facts = HOST_FACTS) {
	try {
		let socket = facts.lstat(helper);
		return isAbsolute(helper) && facts.realpath(helper) === resolve(helper) && socket.isSocket()
			&& socket.uid === 0 && (socket.mode & 0o007) === 0 && rootsOnly(dirname(helper), facts)
			&& posixFilesystem(helper, facts);
	} catch {
		return false;
	}
}

/** Where a pool image's snapshot engine is under its snapshot root (`chopin init --snapshot-root`). */
export function snapshotEngine(root: string) {
	return join(root, "engine", "bin", "atomic");
}

/**
 * The pool image's snapshot tools, as `chopin init` was given them, used only where nobody but root
 * could have placed them: the engine, the snapshot disk and the helper's socket, each at its real
 * path in folders only root can change, and the socket closed to other users. The connector keeps
 * its credential files in the disk's `staging`, a folder only its own user may enter.
 */
export function hostSnapshotPaths(
	image: PoolImage | undefined,
	facts = HOST_FACTS,
): HostSnapshotPaths | undefined {
	let root = image?.snapshotRoot;
	if (process.platform !== "linux" || !root) return undefined;
	let helper = image?.imageHelper;
	if (!helper || ![root, helper].every(isAbsolute)) {
		throw new Error(
			`This pool image's snapshot settings aren't whole. Make the image again with chopin init --snapshot-root DIRECTORY --image-helper SOCKET.`,
		);
	}
	let engine = snapshotEngine(root);
	let staging = join(root, "staging");
	let message =
		`The pool snapshot tools aren't usable: ${engine}, ${root} and the image helper's socket ${helper} must be root's, in folders only root can change, on ext4, XFS, Btrfs or tmpfs, and ${staging} must be this user's own folder with mode 0700.`;
	try {
		let binary = facts.lstat(engine);
		let scratch = facts.lstat(staging);
		if (
			![engine, root, staging].every(path => facts.realpath(path) === resolve(path))
			|| !binary.isFile() || binary.uid !== 0 || (binary.mode & 0o022) !== 0
			|| (binary.mode & constants.S_IXUSR) === 0 || !rootsOnly(dirname(engine), facts)
			|| !rootsOnly(root, facts) || !trustedHelper(helper, facts)
			|| !scratch.isDirectory() || scratch.uid !== facts.uid || (scratch.mode & 0o777) !== 0o700
			|| ![engine, staging].every(path => posixFilesystem(path, facts))
		) throw new Error(message);
	} catch {
		throw new Error(message);
	}
	return {
		engine,
		helper,
		images: join(root, "images"),
		baseCache: join(root, "base"),
		staging,
		slotsDirectory: join(root, "slots"),
		exportsDirectory: join(root, "exports"),
	};
}

type HostSnapshotEnv = {
	storeUrl?: string;
	credentialFile?: string;
	baseStoreUrl?: string;
	baseCredentialFile?: string;
	imageDir?: string;
	baseCacheDir?: string;
	mountHelper?: string;
	helperImageDir?: string;
	helperSlotDir?: string;
	chain?: string;
};
const names: { readonly [K in keyof HostSnapshotEnv]-?: string } = {
	storeUrl: "ATOMIC_SNAPSHOTS_STORAGE",
	credentialFile: "ATOMIC_SNAPSHOTS_CREDENTIAL_FILE",
	baseStoreUrl: "ATOMIC_SNAPSHOTS_BASE_STORAGE",
	baseCredentialFile: "ATOMIC_SNAPSHOTS_BASE_CREDENTIAL_FILE",
	imageDir: "ATOMIC_SNAPSHOTS_IMAGE_DIR",
	baseCacheDir: "ATOMIC_SNAPSHOTS_BASE_CACHE_DIR",
	mountHelper: "ATOMIC_SNAPSHOTS_MOUNT_HELPER",
	helperImageDir: "ATOMIC_SNAPSHOTS_MOUNT_HELPER_IMAGE_DIR",
	helperSlotDir: "ATOMIC_SNAPSHOTS_MOUNT_HELPER_SLOT_DIR",
	chain: "ATOMIC_SNAPSHOTS_CHAIN",
};

async function engineEvents(
	stream: ReadableStream<Uint8Array>,
	signal: AbortSignal,
	captured: () => void,
) {
	let reader = stream.getReader();
	let decoder = new TextDecoder("utf-8", { fatal: true });
	let line = "";
	let size = 0;
	let result: Record<string, unknown> | undefined;
	let cancel = () =>
		background("stop reading snapshot engine events", reader.cancel().catch(() => {}));
	signal.addEventListener("abort", cancel, { once: true });
	try {
		let seenCapture = false;
		while (!signal.aborted) {
			let chunk = await reader.read();
			if (chunk.done) break;
			size += chunk.value.byteLength;
			if (size > REPORT_BYTES) return undefined;
			let lines = (line + decoder.decode(chunk.value, { stream: true })).split("\n");
			line = lines.pop()!;
			for (let record of lines) {
				let value = snapshotObject(JSON.parse(record));
				if (result || !value) return undefined;
				if (value.type === "result") result = value;
				else if (!seenCapture && value.type === "event" && value.event === "checkpoint-captured") {
					seenCapture = true;
					captured();
				} else return undefined;
			}
		}
		if (!signal.aborted && !(line + decoder.decode()).trim()) return result;
	} catch {
		return undefined;
	} finally {
		signal.removeEventListener("abort", cancel);
		cancel();
		reader.releaseLock();
	}
	return undefined;
}

/** What each engine said of key files, by its path: kept once its help ran to its end. */
const keyFileEngines = new Map<string, Promise<boolean>>();
/** The answer each engine's help gave, by its path, once it ran to its end. */
const keyFileAnswers = new Map<string, boolean>();

/** Whether `help` lists `flag` as a flag of its own. */
function lists(help: string, flag: string) {
	return new RegExp(`(?<![\\w-])${flag}(?![\\w-])`).test(help);
}

/**
 * Whether the snapshot engine at `engine` reads both of Chopin's keys from files of their own, the
 * document's (`--encryption-key-file`) and its base's (`--base-encryption-key-file`), as its own help
 * for `host save` lists them: with no store, no key and nothing of this machine's in its environment.
 * An answer is kept once the help ran to its end; a help that couldn't start or didn't end within
 * `withinMs`, its output included (something it left may hold that open), is told no then, and is
 * asked again next time.
 */
export function engineReadsKeyFiles(engine: string, withinMs = EXIT_GRACE_MS): Promise<boolean> {
	let known = keyFileEngines.get(engine);
	if (known) return known;
	let asking: Promise<boolean> = (async () => {
		if (!isAbsolute(engine)) return false;
		// In a process group of its own, so what it leaves behind ends with it at the limit.
		let child = Bun.spawn([engine, "snapshots", "host", "save", "--help"], {
			env: { PATH: "/usr/local/bin:/usr/bin:/bin" },
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
			detached: true,
		});
		let reader = child.stdout.getReader();
		let stopped = false;
		// The limit is the answer's, whatever stopping the help comes to: no at the limit, and asked again.
		let limit = Promise.withResolvers<never>();
		let timer = later("stop a snapshot engine's help that didn't end", withinMs, () => {
			stopped = true;
			limit.reject(new Error("The snapshot engine's help didn't end in time."));
			// The read ends first, and the help is stopped alone where its group can't be; any refusal is
			// logged after.
			let cancelled = reader.cancel();
			let refused: unknown[] = [];
			try {
				if (signalProcessGroup(child.pid, "SIGKILL")) return cancelled;
			} catch (error) {
				refused.push(error);
			}
			try {
				child.kill("SIGKILL");
			} catch (error) {
				refused.push(error);
			}
			return refused.length ? cancelled.then(() => Promise.reject(refused[0])) : cancelled;
		});
		let answer = (async () => {
			let chunks: Uint8Array[] = [];
			for (let read = await reader.read(); !read.done; read = await reader.read()) {
				chunks.push(read.value);
			}
			if (stopped) throw new Error("The snapshot engine's help didn't end in time.");
			let help = new TextDecoder().decode(Buffer.concat(chunks));
			let code = await child.exited;
			if (stopped) throw new Error("The snapshot engine's help didn't end in time.");
			let reads = code === 0 && lists(help, "--encryption-key-file")
				&& lists(help, "--base-encryption-key-file");
			keyFileAnswers.set(engine, reads);
			return reads;
		})();
		// What the help comes to after the limit is no one's answer.
		answer.catch(() => {});
		try {
			return await Promise.race([answer, limit.promise]);
		} finally {
			clearTimeout(timer);
		}
	})().catch(() => {
		// Every caller asking meanwhile is told no alike, and the next is asked again.
		if (keyFileEngines.get(engine) === asking) keyFileEngines.delete(engine);
		return false;
	});
	keyFileEngines.set(engine, asking);
	return asking;
}

function keyForms(key: Uint8Array) {
	let bytes = Buffer.from(key);
	let base64 = bytes.toString("base64");
	return [bytes.toString("hex"), bytes.toString("base64url"), base64, base64.replace(/=+$/, "")];
}

/** Collects every credential and encryption key in a snapshot grant for log redaction. */
export function grantSnapshotSecrets(grant: SnapshotGrant): string[] {
	let secrets: string[] = [grant.credential.sas, grant.base.credential.sas];
	if (grant.encryption) {
		secrets.push(...keyForms(grant.encryption.disk.key), ...keyForms(grant.encryption.base.key));
	}
	if (grant.memory?.writeKey?.key) {
		secrets.push(grant.memory.writeKey.key);
		try {
			secrets.push(...keyForms(Buffer.from(grant.memory.writeKey.key, "base64url")));
		} catch {}
	}
	if (grant.memory?.resume === "memory" && grant.memory.key.key) {
		secrets.push(grant.memory.key.key);
		try {
			secrets.push(...keyForms(Buffer.from(grant.memory.key.key, "base64url")));
		} catch {}
	}
	return secrets.filter(Boolean);
}

/**
 * Redacts credentials and strips terminal controls from snapshot engine stderr, keeping at most the
 * last `limit` characters (where the failure reason appears) on one line.
 */
export function redactSnapshotStderr(
	text: string,
	secrets: readonly string[] = [],
	limit = SHOWN_CHARS,
): string {
	let explicit: string[] = [];
	for (let secret of secrets) {
		if (!secret) continue;
		explicit.push(secret);
		for (let match of secret.matchAll(/(?:^|[?&])sig=([^&\s]+)/gi)) {
			let raw = match[1];
			if (!raw) continue;
			explicit.push(raw);
			try {
				let decoded = decodeURIComponent(raw);
				if (decoded !== raw) explicit.push(decoded);
			} catch {}
		}
	}
	let mask = (value: string) =>
		redacted(value, explicit)
			.replace(URL_QUERY_SECRET, "$1[redacted]")
			.replace(SAS_SIG_PARAM, "$1[redacted]")
			.replace(AUTH_HEADER_SECRET, "$1[redacted]");
	let line = mask(terminalSafe(mask(text))).trim();
	if (!line) return "";
	let chars = [...line];
	return chars.length > limit ? `…${chars.slice(-(limit - 1)).join("")}` : line;
}

async function readStderrTail(
	stream: ReadableStream<Uint8Array>,
	maxBytes: number,
	signal: AbortSignal,
): Promise<string> {
	let reader = stream.getReader();
	let chunks: Uint8Array[] = [];
	let total = 0;
	let truncated = false;
	let eof = false;
	let cancel = () =>
		background("stop reading snapshot engine stderr", reader.cancel().catch(() => {}));
	signal.addEventListener("abort", cancel, { once: true });
	try {
		while (!signal.aborted) {
			let chunk = await reader.read();
			if (chunk.done) {
				if (!signal.aborted) eof = true;
				break;
			}
			let value = chunk.value;
			if (value.byteLength === 0) continue;
			if (value.byteLength >= maxBytes) {
				chunks = [value.subarray(value.byteLength - maxBytes)];
				total = maxBytes;
				truncated = true;
				continue;
			}
			chunks.push(value);
			total += value.byteLength;
			while (total > maxBytes && chunks.length > 0) {
				let excess = total - maxBytes;
				let first = chunks[0]!;
				if (first.byteLength <= excess) {
					chunks.shift();
					total -= first.byteLength;
				} else {
					chunks[0] = first.subarray(excess);
					total -= excess;
				}
				truncated = true;
			}
		}
	} catch {
		// Return whatever bounded tail was captured before abort or stream error.
	} finally {
		signal.removeEventListener("abort", cancel);
		cancel();
		reader.releaseLock();
	}
	if (total === 0) return "";
	let joined = new Uint8Array(total);
	let offset = 0;
	for (let chunk of chunks) {
		joined.set(chunk, offset);
		offset += chunk.byteLength;
	}
	let start = 0;
	if (truncated) {
		// Drop any leading UTF-8 continuation bytes left when slicing mid-character.
		while (start < joined.byteLength && start < 3 && (joined[start]! & 0xc0) === 0x80) {
			start += 1;
		}
	}
	let decoded = new TextDecoder("utf-8", { fatal: false }).decode(joined.subarray(start));
	if (truncated) {
		// Drop the incomplete leading line crossed by the raw capture boundary so a cut credential
		// fragment can never survive redaction; if no complete line follows, omit stderr altogether.
		let firstLineBreak = decoded.indexOf("\n");
		if (firstLineBreak < 0) return "";
		decoded = decoded.slice(firstLineBreak + 1);
	}
	if (!eof) {
		// An interrupted or canceled read (for example a grandchild keeping stderr open past the
		// post-exit grace window) may end mid-credential: drop any unterminated trailing line so
		// only complete lines reach redaction.
		let lastLineBreak = decoded.lastIndexOf("\n");
		if (lastLineBreak < 0) return "";
		decoded = decoded.slice(0, lastLineBreak);
	}
	return decoded;
}

export async function runHostSnapshots(options: {
	engine: string;
	cwd: string;
	args: readonly string[];
	signal: AbortSignal;
	env?: HostSnapshotEnv;
	captured?: () => void;
	secrets?: readonly string[];
}) {
	let { engine, cwd, args, signal, captured, secrets } = options;
	if (!isAbsolute(engine) || !isAbsolute(cwd)) {
		throw new Error("Host snapshot tools need absolute paths.");
	}
	signal.throwIfAborted();
	let env: Record<string, string> = {
		PATH: "/usr/local/bin:/usr/bin:/bin",
		HOME: cwd,
		TMPDIR: cwd,
		ATOMIC_CODING_AGENT_DIR: join(cwd, "agent"),
		ATOMIC_SNAPSHOTS: "1",
		ATOMIC_SNAPSHOTS_SETTINGS_SOURCES: "env,flags",
	};
	for (let key of Object.keys(names) as (keyof HostSnapshotEnv)[]) {
		let setting = options.env?.[key];
		if (setting !== undefined) env[names[key]] = setting;
	}
	let child = Bun.spawn([engine, "snapshots", ...args], {
		cwd,
		env,
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
	});
	let killed: ReturnType<typeof setTimeout> | undefined;
	let stderrTimer: ReturnType<typeof setTimeout> | undefined;
	let stderrStop = new AbortController();
	let stderrSignal = AbortSignal.any([signal, stderrStop.signal]);
	let terminate = () => {
		if (child.exitCode !== null || killed) return;
		child.kill("SIGTERM");
		killed = later(
			"stop a snapshot engine that did not exit",
			EXIT_GRACE_MS,
			() => child.kill("SIGKILL"),
		);
	};
	signal.addEventListener("abort", terminate, { once: true });
	if (signal.aborted) terminate();
	let stderrReading = readStderrTail(child.stderr, STDERR_TAIL_BYTES, stderrSignal);
	try {
		let reading = captured
			? engineEvents(child.stdout, signal, captured)
			: readSnapshotJson(child.stdout, REPORT_BYTES, signal);
		let value = await reading;
		if (value === undefined) terminate();
		let code = await child.exited;
		// Stop waiting on stderr shortly after the process exits, in case a grandchild inherited the pipe.
		stderrTimer = later(
			"stop waiting for snapshot engine stderr",
			STDERR_DRAIN_GRACE_MS,
			() => stderrStop.abort(),
		);
		let rawStderr = await stderrReading;
		signal.throwIfAborted();
		let failed = code !== 0 || value === undefined;
		let stderr = failed ? redactSnapshotStderr(rawStderr, secrets) : "";
		return { code, value, ...(stderr ? { stderr } : {}) };
	} finally {
		signal.removeEventListener("abort", terminate);
		clearTimeout(killed);
		clearTimeout(stderrTimer);
		stderrStop.abort();
		await stderrReading.catch(() => {});
	}
}
