import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BaseBuildReport, BaseCheckpoint } from "./base-build";
import { baseBuildRequest, classifyConnectorError } from "./machine";
import { ConnectorError } from "./mcp";
import { delay } from "./reconnect";
import {
	coreDumpsOff,
	engineReadsKeyFiles,
	HOST_FACTS,
	type hostSnapshotPaths,
	type PathFacts,
	privateMemoryFolder,
	runHostSnapshots,
	swapOff,
} from "./snapshot-engine";
import type { SnapshotKey } from "./snapshot-grant";
import { snapshotObject } from "./snapshot-json";

/**
 * A base build's steps through Atomic's engine and Chopin: the helper's checkpoint of the build's
 * image, its publish, its release, and the build's report. Shared by a build on the host and a
 * build inside a guest machine.
 */

/** How long a base build's cleanup may take: releasing a copy, detaching an image. */
export const CLEANUP_MS = 75_000;

/** The pool image's snapshot tools: Atomic's engine, the image helper and their folders. */
export type HostTools = NonNullable<ReturnType<typeof hostSnapshotPaths>>;

/** Where a base is published, with Chopin's credential for it and when that ends. */
export type StoreGrant = {
	url: string;
	credential: { type: string; sas: string; expiresAt: string };
	/** When the credential ends, on this process's monotonic clock (`performance.now()`). */
	deadline: number;
};

/**
 * What `base checkpoint` answered: the helper's handle for its copy (opaque, passed back as given),
 * the helper's attestation, and the copy's position (1 for the clean checkout, 2 after setup).
 */
export function baseCheckpoint(answer: Record<string, unknown>) {
	let { handle, attestation } = answer;
	let position: 1 | 2 | undefined = answer.position === 1
		? 1
		: answer.position === 2
		? 2
		: undefined;
	if (typeof handle !== "string" || !handle || !snapshotObject(attestation) || !position) {
		return undefined;
	}
	return { handle, attestation, position };
}

/** A base build's call of the host snapshot CLI: one of its host commands, through the image helper. */
export function baseEngineArgs(args: readonly string[], helper: string) {
	return ["host", ...args, "--mount-helper", helper, "--json"];
}

export function baseEngine(host: HostTools, scratch: () => string | undefined) {
	return async (args: string[], signal: AbortSignal) => {
		let folder = scratch();
		if (!folder) throw new Error("The base build's private folder isn't available.");
		let result = await runHostSnapshots({
			engine: host.engine,
			cwd: folder,
			args: baseEngineArgs(args, host.helper),
			env: { baseCacheDir: join(folder, "cache") },
			signal,
		});
		let answer = snapshotObject(result.value);
		if (result.code !== 0 || !answer) {
			let code = snapshotObject(answer?.error)?.code;
			throw new Error(
				code === "secret-in-diff"
					? "The repository base held a credential its build used, so it wasn't published."
					: "Atomic couldn't prepare the repository base. Check the pool image's snapshot tools and storage.",
			);
		}
		return answer;
	};
}

/**
 * Runs `use` with the arguments that hand the engine the repository's base key, which Chopin seals
 * the base under: none where it sent none; else `--encryption-key-file`, a file 0600 in a fresh 0700
 * folder of the machine's private folder in memory (`host.keys`), removed once `use` ends, whatever
 * it came to. Never in an argument's text or an environment, and never on a disk: where this machine
 * can't keep a key in memory alone now, the base isn't published, never published unsealed.
 */
async function withBaseKey<T>(
	host: HostTools,
	key: SnapshotKey | undefined,
	facts: PathFacts,
	use: (args: string[]) => Promise<T>,
): Promise<T> {
	if (!key) return await use([]);
	let keys = host.keys;
	if (
		!coreDumpsOff(facts) || !swapOff(facts) || !keys || !privateMemoryFolder(keys, facts)
		|| !await engineReadsKeyFiles(host.engine)
	) {
		throw new Error(
			"This pool machine can't keep Chopin's encryption keys in memory alone, so it didn't publish the repository's base. Turn swap off and send core dumps to a file in the pool image, and run the connector as its user's systemd service.",
		);
	}
	let folder = await mkdtemp(join(keys, "key-"));
	try {
		let file = join(folder, "base.key");
		await writeFile(file, key.key, { mode: 0o600, flag: "wx" });
		return await use(["--encryption-key-file", file]);
	} finally {
		await rm(folder, { recursive: true, force: true });
	}
}

/**
 * The helper's checkpoint of a base build's image, through Atomic's engine, and the upload that
 * publishes it, sealed under the repository's base key where the job names one. With `secrets`, the
 * publish reads the whole base for each value first and refuses a base that holds one.
 */
export async function engineCheckpoint(
	step: {
		host: HostTools;
		imagePath: string;
		job: { repository: string; commit: string; encryption?: { base: SnapshotKey } };
		scratch: () => string | undefined;
		runEngine: ReturnType<typeof baseEngine>;
		renew: (signal: AbortSignal) => Promise<StoreGrant>;
		secrets?: readonly string[];
		/** What is read of this machine to decide it can hold the key (`HOST_FACTS`). */
		facts?: PathFacts;
	},
	signal: AbortSignal,
): Promise<BaseCheckpoint> {
	let { host, imagePath, job, runEngine, renew } = step;
	let copy = baseCheckpoint(
		await runEngine(
			["checkpoint", "--mount-helper-image-dir", host.images, "--image", imagePath],
			signal,
		),
	);
	if (!copy) throw new Error("The image helper returned an invalid base checkpoint.");
	let { position } = copy;
	let handle = JSON.stringify(copy.handle);
	return {
		attestation: copy.attestation,
		position,
		async upload(signal) {
			let grant = await renew(signal);
			let scratch = step.scratch();
			if (!scratch) throw new Error("The base build's private folder isn't available.");
			let credentialTime = grant.deadline - performance.now();
			if (credentialTime <= 0) throw new Error("Chopin's upload credential expired.");
			let path = join(scratch, "store.json");
			let scan = join(scratch, "scan.json");
			let scanned = step.secrets?.length ? ["--scan-secrets-file", scan] : [];
			await writeFile(path, JSON.stringify(grant.credential), { mode: 0o600, flag: "wx" });
			try {
				if (scanned.length) {
					await writeFile(scan, JSON.stringify({ values: step.secrets }), {
						mode: 0o600,
						flag: "wx",
					});
				}
				let value = await withBaseKey(
					host,
					job.encryption?.base,
					step.facts ?? HOST_FACTS,
					key =>
						runEngine([
							"publish",
							"--handle",
							handle,
							"--storage",
							grant.url,
							"--credential-file",
							path,
							"--repo-url",
							`https://github.com/${job.repository}.git`,
							"--head",
							job.commit,
							...key,
							...scanned,
						], AbortSignal.any([signal, AbortSignal.timeout(credentialTime)])),
				);
				let base = snapshotObject(value.base);
				if (
					typeof base?.baseId !== "string" || typeof base.rawSha256 !== "string"
					|| typeof base.compactSha256 !== "string"
				) throw new Error("Atomic returned incomplete base information.");
				return {
					contentId: base.baseId,
					rawSha256: base.rawSha256,
					compactSha256: base.compactSha256,
				};
			} finally {
				await rm(path, { force: true });
				await rm(scan, { force: true });
			}
		},
		async release() {
			await runEngine(["release", "--handle", handle], AbortSignal.timeout(CLEANUP_MS));
		},
	};
}

async function sendBaseReport(
	url: string,
	machine: string,
	baseId: string,
	report: BaseBuildReport,
	signal: AbortSignal,
) {
	for (let attempt = 0;; attempt++) {
		signal.throwIfAborted();
		try {
			let value = await baseBuildRequest(url, machine, "base-build/result", report, signal);
			if ("failed" in report) {
				if (!value) return;
			} else {
				let base = snapshotObject(value?.base);
				if (
					base?.id === baseId && base.contentId === report.contentId
					&& base.rawSha256 === report.rawSha256 && base.compactSha256 === report.compactSha256
					&& base.kind === (report.setup.ok ? "blueprint" : "clone-only")
				) return;
			}
			throw new Error("Chopin didn't confirm the base build result.");
		} catch (error) {
			if (attempt >= 2 || signal.aborted || classifyConnectorError(error) !== "retry") throw error;
			await delay(1_000 * (attempt + 1), signal);
		}
	}
}

export async function reportBase(
	url: string,
	machine: string,
	baseId: string,
	report: BaseBuildReport,
	signal: AbortSignal,
) {
	try {
		await sendBaseReport(url, machine, baseId, report, signal);
	} catch (error) {
		if (signal.aborted) throw error;
		let failed = { lease: report.lease, failed: true } as const;
		// What an older server can't read (a too-large failure, or a setup that couldn't be used), it
		// refuses whole: told so, the build ends there as a plain failure, so its lease is closed.
		let newer = "failed" in report ? report.reason !== undefined : "unusable" in report.setup;
		if (
			newer && error instanceof ConnectorError && error.status === 400
			&& error.code === "invalid-request"
		) {
			await sendBaseReport(url, machine, baseId, failed, signal);
			return;
		}
		// A base Chopin didn't take, refused or not answered for, is let go of as a failed build, once,
		// by its lease, so its lease is closed rather than left open until it runs out. A base Chopin
		// recorded meanwhile stays recorded: that spent the lease, so the failure changes nothing.
		if (!("failed" in report)) {
			await sendBaseReport(url, machine, baseId, failed, signal).catch(() => {});
		}
		throw error;
	}
}
