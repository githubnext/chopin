import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { baseBuildRequest, classifyConnectorError, errorCode, serverBuildsBases } from "./machine";
import { askImageHelper } from "./pool-image-helper";
import { hostSnapshotPaths, runHostSnapshots } from "./snapshot-engine";
import { snapshotObject } from "./snapshot-json";
import { BUILDER_SETUP, builderBlueprint, setupOutcome } from "./builder-blueprint";
import { type BaseBuildReport, runBaseBuild } from "./base-build";
import { guestRepositoryPath } from "./launch-spec";
import { delay } from "./reconnect";
import { type Launch, type Sandbox, spawnIn } from "./sandbox";
import { stopBackend } from "./planner";
import { cloneBaseSource } from "./checkouts";
import type { Output } from "./output";

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const SEGMENT = /^[A-Za-z0-9_-]{1,128}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const GIB = 1024 ** 3;
const CLEANUP_MS = 75_000;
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
 * credentials' ends, by Chopin's own times for them.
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
	};
}

type BuilderJob = NonNullable<ReturnType<typeof jobOf>>;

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

type PoolBuilderOptions = {
	url: string;
	machine: string;
	env: NodeJS.ProcessEnv;
	helper: string | undefined;
	capabilities: readonly string[];
	sandbox: Sandbox;
	output: Output;
};

export function poolBaseBuilder(options: PoolBuilderOptions) {
	let { env, capabilities, sandbox, output } = options;
	let labels = capabilities.filter(label => label.startsWith("image:"));
	let image = labels.length === 1 ? labels[0]!.slice(6) : undefined;
	if (!image || !env.CHOPIN_HOST_ATOMIC) return;
	if (process.platform !== "linux") {
		output.error(
			"This machine can't build repository bases. Use a Linux pool image with the image helper.",
		);
		return;
	}
	if (sandbox.report.engine !== "mxc") return;
	let raw = env.CHOPIN_SNAPSHOT_IMAGE_BYTES;
	let sizeBytes = Number(raw);
	let tools: ReturnType<typeof hostSnapshotPaths>;
	let blueprint: ReturnType<typeof builderBlueprint>;
	try {
		if (
			!raw || !/^\d+$/.test(raw) || !Number.isSafeInteger(sizeBytes) || sizeBytes < GIB
			|| sizeBytes % 4096 !== 0
		) {
			throw new Error(
				"Set CHOPIN_SNAPSHOT_IMAGE_BYTES in the pool image to a whole multiple of 4096 bytes, at least 1 GiB.",
			);
		}
		tools = hostSnapshotPaths(env, options.helper);
		if (!tools) return;
		blueprint = builderBlueprint(env);
	} catch (error) {
		output.error(
			error instanceof Error ? error.message : "The pool image's base tools aren't set up.",
		);
		return;
	}
	let host = tools;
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
		return (signal: AbortSignal) =>
			runPoolBase(options, host, blueprint, sizeBytes, job, signal, async signal => {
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
	host: NonNullable<ReturnType<typeof hostSnapshotPaths>>,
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
	let runEngine = async (args: string[], signal: AbortSignal) => {
		if (!scratch) throw new Error("The base build's private folder isn't available.");
		let result = await runHostSnapshots({
			engine: host.engine,
			cwd: scratch,
			args: baseEngineArgs(args, host.helper),
			env: { baseCacheDir: join(scratch, "cache") },
			signal,
		});
		let answer = snapshotObject(result.value);
		if (result.code !== 0 || !answer) {
			throw new Error(
				"Atomic couldn't prepare the repository base. Check the pool image's snapshot tools and storage.",
			);
		}
		return answer;
	};
	let report = (result: BaseBuildReport, signal: AbortSignal) =>
		reportBase(url, machine, job.baseId, result, signal);
	let outcome = await runBaseBuild({
		leaseId: job.leaseId,
		deadline: job.deadline,
		signal,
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
			async checkpoint(signal) {
				let copy = baseCheckpoint(
					await runEngine([
						"checkpoint",
						"--mount-helper-image-dir",
						host.images,
						"--image",
						imagePath,
					], signal),
				);
				if (!copy) throw new Error("The image helper returned an invalid base checkpoint.");
				let { position } = copy;
				let handle = JSON.stringify(copy.handle);
				return {
					attestation: copy.attestation,
					position,
					async upload(signal) {
						let grant = await renew(signal);
						if (!scratch) throw new Error("The base build's private folder isn't available.");
						let credentialTime = grant.deadline - performance.now();
						if (credentialTime <= 0) throw new Error("Chopin's upload credential expired.");
						let path = join(scratch, "store.json");
						await writeFile(path, JSON.stringify(grant.credential), { mode: 0o600, flag: "wx" });
						try {
							let value = await runEngine([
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
							], AbortSignal.any([signal, AbortSignal.timeout(credentialTime)]));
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
						}
					},
					async release() {
						await runEngine(["release", "--handle", handle], AbortSignal.timeout(CLEANUP_MS));
					},
				};
			},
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

async function reportBase(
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
