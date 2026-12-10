import { ConnectorError } from "./mcp";
import { errorLine } from "./terminal-text";

const MAX_LEASE_MS = 60 * 60_000;
const UPLOAD_RESERVE_MS = 15 * 60_000;
const CONTENT_ID = /^base-[0-9a-f]{32}$/;

/** Why a repository's setup couldn't be used (see `UNUSABLE` in builder-blueprint.ts). */
export type SetupUnusable = "invalid" | "unsupported" | "failed";

/**
 * How a repository's setup went: whichever way it failed, its base is the clean checkout, and Chopin
 * is told why in its own words.
 */
export type BaseSetup =
	| { ok: true }
	| { ok: false; step: number; exitCode: number }
	| { ok: false; timedOut: true }
	| { ok: false; unusable: SetupUnusable };

export type PublishedBase = { contentId: string; rawSha256: string; compactSha256: string };

export type BaseBuildReport =
	| (PublishedBase & { lease: string; attestation: unknown; setup: BaseSetup })
	| { lease: string; failed: true; reason?: "too-large" };

export type BaseCheckpoint = {
	attestation: unknown;
	position: 1 | 2;
	upload(signal: AbortSignal): Promise<PublishedBase>;
	release(): Promise<void>;
};

export type BaseBuildRuntime = {
	mount(signal: AbortSignal): Promise<void>;
	clone(signal: AbortSignal): Promise<void>;
	checkpoint(signal: AbortSignal): Promise<BaseCheckpoint>;
	setup(signal: AbortSignal): Promise<BaseSetup>;
	detach(): Promise<void>;
	report(report: BaseBuildReport, signal: AbortSignal): Promise<void>;
};

type BuildOutcome = "reported" | "failed" | "stopped" | "unconfirmed";

export async function runBaseBuild(options: {
	leaseId: string;
	/** When the lease ends, on this process's monotonic clock (`performance.now()`). */
	deadline: number;
	runtime: BaseBuildRuntime;
	signal: AbortSignal;
	/** A line for this machine's own log, which Chopin is never sent. */
	told?: (line: string) => void;
}): Promise<BuildOutcome> {
	let { deadline: expiresAt, leaseId: lease, runtime } = options;
	let remaining = expiresAt - performance.now();
	if (!Number.isFinite(remaining) || remaining <= 0 || options.signal.aborted) return "stopped";
	let signal = AbortSignal.any([
		options.signal,
		AbortSignal.timeout(Math.min(remaining, MAX_LEASE_MS)),
	]);
	let active = () => !signal.aborted && performance.now() < expiresAt;
	let checkLease = () => {
		if (!active()) throw new Error("The base build lease has ended.");
	};
	let checkpoint: BaseCheckpoint | undefined;
	let report: BaseBuildReport = { lease, failed: true };
	try {
		try {
			await runtime.mount(signal);
			checkLease();
			await runtime.clone(signal);
			checkLease();
			checkpoint = await runtime.checkpoint(signal);
			if (checkpoint.position !== 1) {
				throw new Error("The image helper didn't return the clean checkout.");
			}
			checkLease();
			let setup = await setupBeforeUpload(runtime, signal, expiresAt - UPLOAD_RESERVE_MS);
			checkLease();
			if (setup.ok) {
				await checkpoint.release();
				checkpoint = undefined;
				checkLease();
				checkpoint = await runtime.checkpoint(signal);
				if (checkpoint.position !== 2) {
					throw new Error("The image helper didn't return the prepared base.");
				}
				checkLease();
			}
			let base = await checkpoint.upload(signal);
			if (
				!CONTENT_ID.test(base.contentId) || !/^[0-9a-f]{64}$/.test(base.rawSha256)
				|| !/^[0-9a-f]{64}$/.test(base.compactSha256)
			) throw new Error("The base uploader returned incomplete integrity information.");
			report = { ...base, lease, attestation: checkpoint.attestation, setup };
		} finally {
			try {
				await checkpoint?.release();
			} finally {
				await runtime.detach();
			}
		}
	} catch (error) {
		report = { lease, failed: true };
		// A base the pool image helper finds too large to check stays so, however often it is built:
		// Chopin is told so, in its own words, and this machine's log keeps the helper's, which name the
		// size and the limit. Any other failure's own words stay in this machine's log too.
		if (error instanceof ConnectorError && error.code === "pool-image-too-large") {
			report = { lease, failed: true, reason: "too-large" };
			options.told?.(
				`The pool image helper found this repository's base too large to check: ${error.message}`,
			);
		} else {
			options.told?.(`This machine didn't make a repository base: ${errorLine(error)}`);
		}
	}
	if (!active()) return "stopped";
	try {
		await runtime.report(report, signal);
		return "failed" in report ? "failed" : "reported";
	} catch {
		return "unconfirmed";
	}
}

async function setupBeforeUpload(
	runtime: BaseBuildRuntime,
	lease: AbortSignal,
	deadline: number,
): Promise<BaseSetup> {
	let remaining = deadline - performance.now();
	if (remaining <= 0) return { ok: false, timedOut: true };
	let timeout = AbortSignal.timeout(Math.min(remaining, MAX_LEASE_MS));
	let signal = AbortSignal.any([lease, timeout]);
	try {
		let result = await runtime.setup(signal);
		if (!timeout.aborted && performance.now() < deadline) return result;
	} catch (error) {
		if (!timeout.aborted || lease.aborted) throw error;
	}
	return { ok: false, timedOut: true };
}
