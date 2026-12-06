import { constants, lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { background, later } from "./background";
import { readSnapshotJson, snapshotObject } from "./snapshot-json";

const REPORT_BYTES = 256 * 1024;
const EXIT_GRACE_MS = 15_000;

export type HostSnapshotPaths = {
	engine: string;
	helper: string;
	images: string;
	baseCache: string;
	staging: string;
	slotsDirectory: string;
	exportsDirectory: string;
};

export function hostSnapshotPaths(
	env: NodeJS.ProcessEnv,
	helper = env.CHOPIN_IMAGE_HELPER,
): HostSnapshotPaths | undefined {
	let { CHOPIN_HOST_ATOMIC: engine, CHOPIN_SNAPSHOT_ROOT: root } = env;
	if (process.platform !== "linux" || (!engine && !root)) return undefined;
	let message =
		"The pool snapshot tools aren't set up. Check CHOPIN_HOST_ATOMIC, CHOPIN_SNAPSHOT_ROOT, and CHOPIN_IMAGE_HELPER in the pool image.";
	if (!engine || !root || !helper || ![engine, root, helper].every(isAbsolute)) {
		throw new Error(message);
	}
	try {
		let binary = lstatSync(engine);
		let disk = lstatSync(root);
		if (
			!binary.isFile() || binary.uid !== 0 || (binary.mode & 0o022) !== 0
			|| (binary.mode & constants.S_IXUSR) === 0
			|| !disk.isDirectory() || disk.uid !== 0 || (disk.mode & 0o022) !== 0
			|| realpathSync(engine) !== resolve(engine) || realpathSync(root) !== resolve(root)
		) throw new Error(message);
	} catch {
		throw new Error(message);
	}
	return {
		engine,
		helper,
		images: join(root, "images"),
		baseCache: join(root, "base"),
		staging: join(root, "staging"),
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

export async function runHostSnapshots(options: {
	engine: string;
	cwd: string;
	args: readonly string[];
	signal: AbortSignal;
	env?: HostSnapshotEnv;
	captured?: () => void;
}) {
	let { engine, cwd, args, signal, captured } = options;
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
		stderr: "ignore",
	});
	let killed: ReturnType<typeof setTimeout> | undefined;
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
	try {
		let reading = captured
			? engineEvents(child.stdout, signal, captured)
			: readSnapshotJson(child.stdout, REPORT_BYTES, signal);
		let value = await reading;
		if (value === undefined) terminate();
		let code = await child.exited;
		signal.throwIfAborted();
		return { code, value };
	} finally {
		signal.removeEventListener("abort", terminate);
		clearTimeout(killed);
	}
}
