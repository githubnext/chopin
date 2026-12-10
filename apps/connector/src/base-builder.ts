import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { baseBuildRequest, errorCode, serverBuildsBases } from "./machine";
import { askImageHelper } from "./pool-image-helper";
import { hostSnapshotPaths, keysInMemory } from "./snapshot-engine";
import { snapshotObject } from "./snapshot-json";
import { readKey } from "./snapshot-grant";
import { BUILDER_SETUP, builderBlueprint, setupOutcome } from "./builder-blueprint";
import { type BaseBuildReport, runBaseBuild } from "./base-build";
import { guestRepositoryPath } from "./launch-spec";
import { type Launch, type Sandbox, spawnIn } from "./sandbox";
import { stopBackend } from "./planner";
import { cloneBaseSource } from "./checkouts";
import type { Output } from "./output";
import type { PoolImage } from "./config";
import { runGuestBase } from "./guest-base-build";
import {
	baseEngine,
	CLEANUP_MS,
	engineCheckpoint,
	type HostTools,
	reportBase,
} from "./base-engine";
import type { GuestMachines } from "./vm-session";

export { baseCheckpoint, baseEngineArgs } from "./base-engine";

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const GIB = 1024 ** 3;

/** A repository base image's size the snapshot engine takes: whole 4 KiB blocks, at least 1 GiB. */
export function imageSize(bytes: number) {
	return Number.isSafeInteger(bytes) && bytes >= GIB && bytes % 4096 === 0;
}

/**
 * `chopin init --snapshot-image-size SIZE` in bytes: a whole number of bytes, or of GiB (`64GiB`),
 * as {@link imageSize} takes; anything else is `undefined`.
 */
export function imageSizeBytes(size: string) {
	let match = /^([1-9][0-9]{0,15})(GiB)?$/.exec(size);
	if (!match) return undefined;
	let bytes = Number(match[1]) * (match[2] ? GIB : 1);
	return imageSize(bytes) ? bytes : undefined;
}

/** The longest builder lease Chopin gives. */
const BUILDER_LEASE_MS = 60 * 60_000;

function validPart(value: unknown): value is string {
	return typeof value === "string" && /^[A-Za-z0-9_.-]+$/.test(value) && !/^\.+$/.test(value);
}

function date(value: unknown) {
	return typeof value === "string"
		? Date.parse(value)
		: typeof value === "number"
		? value
		: NaN;
}

/**
 * A base build job Chopin sent, or none when it is unusable. Its lease's end is read only from how
 * long Chopin said the lease has left as it answered (`expiresInMs`), counted from `receivedAt` on
 * this process's monotonic clock, never from this machine's clock: so are its clone and store
 * credentials' ends, by Chopin's own times for them. With Chopin's snapshot encryption on, it names
 * the repository's base key, which its base is sealed under (`encryption.base`).
 */
export function jobOf(value: unknown, expectedImage: string, receivedAt = performance.now()) {
	let job = snapshotObject(value);
	let lease = snapshotObject(job?.lease);
	let repository = snapshotObject(job?.repository);
	let github = snapshotObject(job?.github);
	let store = snapshotObject(job?.store);
	let credential = snapshotObject(store?.credential);
	if (!job || !lease || !repository || !github || !store || !credential) return;
	let { leaseId, baseId, commit, os, image } = job;
	let { id, owner, name } = repository;
	let { token } = github;
	let { sas } = credential;
	let expiresAt = date(job.expiresAt);
	let storeExpiry = date(credential.expiresAt);
	let cloneExpiry = date(github.expiresAt);
	let { expiresInMs } = job;
	// A key Chopin handed out that can't be read is a job this builder can't use, never one without.
	let sealed = job.encryption === undefined ? undefined : snapshotObject(job.encryption);
	let baseKey = sealed && readKey(sealed.base);
	if (job.encryption !== undefined && (!baseKey || Object.keys(sealed!).length !== 1)) return;
	// Chopin's clock as it answered, from which its other times are read.
	let answeredAt = expiresAt - (expiresInMs as number);
	let cloneLeft = cloneExpiry - answeredAt;
	let storeLeft = storeExpiry - answeredAt;
	if (
		typeof leaseId !== "string" || !UUID.test(leaseId) || typeof baseId !== "string"
		|| !UUID.test(baseId)
		|| typeof commit !== "string" || !COMMIT.test(commit) || os !== "linux"
		|| image !== expectedImage
		|| typeof id !== "string" || !SEGMENT.test(id) || !validPart(owner) || !validPart(name)
		|| typeof token !== "string" || !/^[!-~]+$/.test(token)
		|| typeof expiresInMs !== "number" || !Number.isSafeInteger(expiresInMs) || expiresInMs <= 0
		|| expiresInMs > BUILDER_LEASE_MS || !Number.isFinite(expiresAt)
		|| !(cloneLeft > 0 && cloneExpiry <= expiresAt)
		|| credential.type !== "azure-sas" || typeof sas !== "string" || !sas
		|| !(storeLeft > 0 && storeExpiry <= expiresAt)
		|| typeof store.url !== "string" || typeof store.host !== "string"
	) return;
	let url = URL.parse(store.url);
	if (
		!url || url.protocol !== "https:" || url.host !== store.host || url.port || url.username
		|| url.password
		|| url.search || url.hash || !url.hostname.endsWith(".blob.core.windows.net")
		|| !url.pathname.endsWith(`/${id}/_bases/${baseId}`) || url.pathname.split("/").length !== 5
	) return;
	return {
		lease,
		leaseId,
		baseId,
		commit,
		expiresAt,
		deadline: receivedAt + expiresInMs,
		repository: `${owner}/${name}`,
		repositoryId: id,
		clone: { token, deadline: receivedAt + cloneLeft },
		store: {
			url: url.href,
			credential: { type: "azure-sas", sas, expiresAt: new Date(storeExpiry).toISOString() },
			deadline: receivedAt + storeLeft,
		},
		...(baseKey ? { encryption: { base: baseKey } } : {}),
	};
}

export type BuilderJob = NonNullable<ReturnType<typeof jobOf>>;

export type PoolBuilderOptions = {
	url: string;
	machine: string;
	/** The snapshot tools and image helper `chopin init` was given for this machine's image. */
	image: PoolImage | undefined;
	capabilities: readonly string[];
	sandbox: Sandbox;
	output: Output;
	/**
	 * The guest machines of a pool image whose Planners run in machines of their own: a base is then
	 * built inside a guest machine, from the image's prepared guest disk, instead of on the host.
	 */
	guests?: GuestMachines;
	/** What checks the host's blueprint runner (`builderBlueprint`), which a stand-in answers. */
	blueprint?: typeof builderBlueprint;
	/**
	 * The private folder in memory `connect` made for Chopin's keys (`snapshotKeyFolder`), which a
	 * base's key is handed to the engine in: without it, no base is built under a key.
	 */
	keys?: string;
};

export function poolBaseBuilder(options: PoolBuilderOptions) {
	let { capabilities, sandbox, output } = options;
	let labels = capabilities.filter(label => label.startsWith("image:"));
	let image = labels.length === 1 ? labels[0]!.slice(6) : undefined;
	let root = options.image?.snapshotRoot;
	if (!image || !root) return;
	if (process.platform !== "linux") {
		output.error(
			"This machine can't build repository bases. Use a Linux pool image with the image helper.",
		);
		return;
	}
	let { guests } = options;
	if (!guests && sandbox.report.engine !== "mxc") return;
	let sizeBytes = options.image?.snapshotImageBytes ?? 0;
	let tools: ReturnType<typeof hostSnapshotPaths>;
	// A guest machine runs the blueprint with the tools disk's own Atomic, so the host needs none.
	let blueprint: ReturnType<typeof builderBlueprint> | undefined;
	try {
		// A guest machine's disk has the size of the pool image's prepared guest disk.
		if (!guests && !imageSize(sizeBytes)) {
			throw new Error(
				"This pool image builds repository bases on the host but has no base image size. Make the image again with chopin init --snapshot-image-size SIZE, such as 64GiB.",
			);
		}
		tools = hostSnapshotPaths(options.image);
		if (!tools) return;
		if (!guests) blueprint = (options.blueprint ?? builderBlueprint)(root);
	} catch (error) {
		output.error(
			error instanceof Error ? error.message : "The pool image's base tools aren't set up.",
		);
		return;
	}
	let host: HostTools = { ...tools, ...options.keys ? { keys: options.keys } : {} };
	let { url, machine } = options;
	let discovery: { enabled: boolean; until: number } | undefined;
	return async (signal: AbortSignal) => {
		if (signal.aborted) return;
		if (!discovery || discovery.until < Date.now()) {
			let enabled = await serverBuildsBases(url, signal).catch(() => false);
			discovery = { enabled, until: Date.now() + 60_000 };
		}
		if (!discovery.enabled || signal.aborted) return;
		let ask = (signal: AbortSignal) => baseBuildRequest(url, machine, "base-build", {}, signal);
		let answer = await ask(signal);
		if (!answer) return;
		let job = jobOf(answer, image);
		if (!job) {
			return async (signal: AbortSignal) => {
				output.error(
					"Chopin sent an unusable base build job. Check the server and pool connector releases.",
				);
				await refuseBaseBuild(url, machine, answer, signal);
			};
		}
		// A base sealed under a key is built only where its key can be kept in memory alone now: one
		// that couldn't be published is let go of at once, rather than built for nothing.
		if (job.encryption && !keysInMemory(host)) {
			return async (signal: AbortSignal) => {
				output.error(
					"This pool machine can't keep Chopin's encryption keys in memory alone, so it didn't build the repository's base. Turn swap off and send core dumps to a file in the pool image, and run the connector as its user's systemd service.",
				);
				await refuseBaseBuild(url, machine, answer, signal);
			};
		}
		let run = (signal: AbortSignal, renew: (signal: AbortSignal) => Promise<BuilderJob["store"]>) =>
			guests
				? runGuestBase({ ...options, guests }, host, job, signal, renew)
				: runPoolBase(options, host, blueprint!, sizeBytes, job, signal, renew);
		return (signal: AbortSignal) =>
			run(signal, async signal => {
				let renewed = jobOf(await ask(signal), image);
				if (
					!renewed || renewed.leaseId !== job.leaseId || renewed.baseId !== job.baseId
					|| renewed.repositoryId !== job.repositoryId || renewed.repository !== job.repository
					|| renewed.commit !== job.commit || renewed.expiresAt !== job.expiresAt
					|| renewed.store.url !== job.store.url
				) {
					throw new Error("Chopin didn't renew this base's store credential.");
				}
				return renewed.store;
			});
	};
}

async function runPoolBase(
	options: PoolBuilderOptions,
	host: HostTools,
	blueprint: ReturnType<typeof builderBlueprint>,
	sizeBytes: number,
	job: BuilderJob,
	signal: AbortSignal,
	renew: (signal: AbortSignal) => Promise<BuilderJob["store"]>,
) {
	let { url, machine, output, sandbox } = options;
	let slot = job.baseId;
	let imagePath = join(host.images, `${slot}.img`);
	let snapshot = { exportsDirectory: host.exportsDirectory, slot };
	let repository = guestRepositoryPath(job.repository);
	let cwd = join(host.exportsDirectory, `${slot}.work`, repository.split("/").at(-1)!);
	let scratch: string | undefined;
	let createAsked = false;
	let runEngine = baseEngine(host, () => scratch);
	let report = (result: BaseBuildReport, signal: AbortSignal) =>
		reportBase(url, machine, job.baseId, result, signal);
	let outcome = await runBaseBuild({
		leaseId: job.leaseId,
		deadline: job.deadline,
		signal,
		told: line => output.error(line),
		runtime: {
			async mount(signal) {
				scratch = await mkdtemp(join(host.staging, "base-"));
				createAsked = true;
				let created = await askImageHelper(host.helper, {
					op: "create",
					sizeBytes,
					lease: job.lease,
				}, signal);
				if (created.imageId !== slot) {
					throw new Error("The image helper returned the wrong base image.");
				}
				await askImageHelper(host.helper, { op: "attach", imageId: slot, slot }, signal);
			},
			async clone(signal) {
				if (!scratch) throw new Error("The base build's private folder isn't available.");
				let clone = join(scratch, "clone");
				let path = join(scratch, "github");
				let source;
				await writeFile(path, `${job.clone.token}\n`, { mode: 0o600, flag: "wx" });
				try {
					let cloneDeadline = job.clone.deadline - performance.now();
					if (cloneDeadline <= 0) throw new Error("Chopin's checkout credential expired.");
					source = await cloneBaseSource(
						job.repository,
						job.commit,
						path,
						clone,
						AbortSignal.any([signal, AbortSignal.timeout(cloneDeadline)]),
					);
				} finally {
					await rm(path, { force: true });
				}
				let result = await runInBuilder(sandbox, {
					command: ["true"],
					cwd: repository,
					env: {},
					stdin: "ignore",
					kind: "build",
					snapshot,
					repository: { ...source, path: repository, commit: job.commit, dissociate: true },
				}, signal);
				if (result.code !== 0) {
					throw new Error("The repository wasn't checked out in the base image.");
				}
				await rm(clone, { recursive: true, force: true });
			},
			checkpoint: signal =>
				engineCheckpoint(
					{ host, imagePath, job, scratch: () => scratch, runEngine, renew },
					signal,
				),
			async setup(signal) {
				let result = await runInBuilder(sandbox, {
					command: [
						"node",
						"--input-type=module",
						"--eval",
						BUILDER_SETUP,
						blueprint.entry,
						job.repository,
					],
					cwd,
					env: {},
					stdin: "ignore",
					kind: "build",
					snapshot,
					reads: [blueprint.modules],
				}, signal);
				if (result.code !== 0) {
					throw new Error("The pool sandbox couldn't run the repository's setup.");
				}
				return setupOutcome(result.stdout);
			},
			async detach() {
				try {
					if (createAsked) {
						await askImageHelper(
							host.helper,
							{ op: "detach", imageId: slot },
							AbortSignal.timeout(CLEANUP_MS),
						);
					}
				} catch (error) {
					if (errorCode(error) !== "pool-image-not-attached") throw error;
				} finally {
					if (scratch) await rm(scratch, { recursive: true, force: true });
				}
			},
			report,
		},
	});
	if (outcome === "failed") {
		output.error(
			"This machine didn't make a repository base. Check the pool image helper, the repository, and the snapshot store.",
		);
	}
	if (outcome === "unconfirmed") {
		output.error(
			"This machine couldn't confirm its base build result with Chopin. Check the server's pool logs.",
		);
	}
}

/**
 * A base build job this builder can't use is reported failed, once, by its lease, so Chopin ends
 * the build and spends the machine as it would a build that failed, rather than losing it.
 */
export async function refuseBaseBuild(
	url: string,
	machine: string,
	answer: unknown,
	signal: AbortSignal,
) {
	let lease = snapshotObject(answer)?.leaseId;
	if (typeof lease !== "string" || !UUID.test(lease)) return;
	await reportBase(url, machine, "", { lease, failed: true }, signal).catch(() => {});
}

async function runInBuilder(sandbox: Sandbox, launch: Launch, signal: AbortSignal) {
	signal.throwIfAborted();
	let guest = spawnIn(sandbox, launch);
	let stopping: Promise<void> | undefined;
	let cancel = () => {
		stopping ??= stopBackend(guest);
	};
	let stdout = "";
	let truncated = false;
	guest.stdout.on("data", (chunk: Buffer) => {
		if (stdout.length + chunk.byteLength > 4096) truncated = true;
		else if (!truncated) stdout += chunk.toString("utf8");
	});
	guest.stderr.resume();
	let done = Promise.withResolvers<number | null>();
	guest.once("error", () => done.resolve(null));
	guest.once("close", code => done.resolve(code));
	signal.addEventListener("abort", cancel, { once: true });
	if (signal.aborted) cancel();
	try {
		let code = await done.promise;
		return { code, stdout: truncated ? "" : stdout };
	} finally {
		signal.removeEventListener("abort", cancel);
		cancel();
		await stopping;
	}
}
