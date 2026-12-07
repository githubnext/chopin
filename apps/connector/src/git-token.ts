import { background, later } from "./background";
import { classifyConnectorError, errorCode, type GitHubAccount, machineGitToken } from "./machine";
import { renewalDelay, retryDelay, transient } from "./reconnect";

/** A launch's git proxy token lasts up to an hour; it is renewed 10 minutes before expiry. */
export const RENEW_GIT_BEFORE_MS = 10 * 60_000;
const RETRY_MS = 30_000;
const RETRY_MAX_MS = 5 * 60_000;
const REQUEST_MS = 15_000;
const REMEMBERED = 8;
const UNAUTHORIZED_COOLDOWN_MS = 5_000;

/** Refusals that mean the launch is over, so no retry can succeed. */
const OVER = new Set([
	"run-unknown",
	"credential-invalid",
	"machine-revoked",
	"machine-reauthorize",
	"launch-ended",
	"invalid_grant",
	"invalid_target",
]);

export type GitCredential = { planner: string } | { run: string };

export type MemoryGitToken = {
	/** The current in-memory git token and its expiry while unexpired; never written to disk. */
	current(): { token: string; expiresAt: number } | undefined;
	/** The App bot commit identity returned by `/oauth/token` when available. */
	identity?: GitHubAccount;
	/** The verified requester identity returned by `/oauth/token` when available. */
	starter?: GitHubAccount;
	/** Aborts when the git token expires without a renewal or Chopin says the launch is over. */
	expired: AbortSignal;
	/** Exchanges a fresh git token using `credential` (e.g. on Planner credential renewal). */
	renew(credential?: GitCredential): Promise<void>;
	/** Triggers a coalesced renewal after the git proxy answers `401`. */
	refreshOnUnauthorized(): void;
	/** Every `chopin_git_` token handed out so far, for log/failure masking (never `scan.json`). */
	secrets(): string[];
	/** Synchronously clears memory, cancels timers, and aborts any renewal in flight. */
	revokeNow(): void;
	/** Stops renewing and clears the token from memory. */
	stop(): Promise<void>;
};

export type MemoryGitTokenOptions = {
	url: string;
	machine: string;
	credential: GitCredential;
	/** Whether to renew on a timer ahead of expiry (runs: true; Planners also renew on credential rotation). */
	scheduled: boolean;
	renewBeforeMs?: number;
	retryMs?: number;
	floorMs?: number;
	unauthorizedCooldownMs?: number;
	exchange?: (
		url: string,
		machine: string,
		credential: GitCredential,
		signal: AbortSignal,
	) => Promise<{
		token: string;
		expiresAt: number;
		identity?: GitHubAccount;
		starter?: GitHubAccount;
	}>;
};

/**
 * Keeps a launch's exchanged `ORIGIN/git` token strictly in connector process memory, never
 * writing it to any file, environment variable, argv, or snapshot scan list. Fails closed if the
 * initial exchange fails (never falling back to a full GitHub App token on the VM).
 */
export async function memoryGitToken(options: MemoryGitTokenOptions): Promise<MemoryGitToken> {
	let credential = options.credential;
	let exchange = options.exchange ?? machineGitToken;
	let retryMs = options.retryMs ?? RETRY_MS;
	let unauthorizedCooldownMs = options.unauthorizedCooldownMs ?? UNAUTHORIZED_COOLDOWN_MS;
	let asking = new AbortController();
	let lapsed = new AbortController();
	let seen: string[] = [];
	let active: { token: string; expiresAt: number } | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let expiry: ReturnType<typeof setTimeout> | undefined;
	let generation = 0;
	let failures = 0;
	let stopped = false;
	let inFlight: Promise<void> | undefined;
	let lastUnauthorized = 0;

	let askOnce = () =>
		exchange(
			options.url,
			options.machine,
			credential,
			AbortSignal.any([asking.signal, AbortSignal.timeout(REQUEST_MS)]),
		);

	let watchExpiry = (expiresAt: number) => {
		clearTimeout(expiry);
		let which = generation;
		expiry = later(
			"clear an expired git proxy token",
			Math.min(Math.max(expiresAt - Date.now(), 0), 2 ** 31 - 1),
			() => {
				if (stopped || generation !== which) return;
				active = undefined;
				if (!lapsed.signal.aborted) {
					lapsed.abort(
						new Error(
							"Chopin's git proxy token expired before it could be renewed.",
						),
					);
				}
			},
		);
		expiry.unref?.();
	};

	let schedule = (delay: number) => {
		if (stopped) return;
		clearTimeout(timer);
		timer = later(
			"renew a git proxy token",
			Math.min(Math.max(delay, 0), 2 ** 31 - 1),
			() => runRenew(),
		);
		timer.unref?.();
	};

	let install = (next: { token: string; expiresAt: number }, isRenewal: boolean) => {
		failures = 0;
		generation++;
		active = next;
		seen.push(next.token);
		if (seen.length > REMEMBERED) seen.shift();
		watchExpiry(next.expiresAt);
		if (options.scheduled) {
			let left = next.expiresAt - Date.now();
			schedule(
				renewalDelay(
					left - Math.min(options.renewBeforeMs ?? RENEW_GIT_BEFORE_MS, left / 2),
					isRenewal ? options.floorMs ?? retryMs : 0,
				),
			);
		}
	};

	let runRenew = (): Promise<void> => {
		if (inFlight) return inFlight;
		inFlight = (async () => {
			if (stopped) return;
			try {
				let next = await askOnce();
				if (stopped) return;
				install(next, true);
			} catch (error) {
				if (stopped) return;
				let code = errorCode(error);
				let isOver = (code && OVER.has(code)) || classifyConnectorError(error) === "revoked";
				if (!isOver && transient(classifyConnectorError(error))) {
					let wait = retryDelay(Math.min(retryMs * 2 ** failures++, RETRY_MAX_MS));
					schedule(wait);
				} else if (isOver) {
					stopped = true;
					clearTimeout(timer);
					clearTimeout(expiry);
					active = undefined;
					if (!lapsed.signal.aborted) {
						lapsed.abort(
							error instanceof Error
								? error
								: new Error("Chopin no longer issues git tokens for this launch."),
						);
					}
				} else {
					schedule(retryDelay(Math.min(retryMs * 2 ** failures++, RETRY_MAX_MS)));
				}
			} finally {
				inFlight = undefined;
			}
		})();
		return inFlight;
	};

	// Fail closed on initial exchange: if Chopin refuses or cannot issue a git token, no relay starts.
	let first = await askOnce();
	install(first, false);

	return {
		current() {
			if (stopped || !active || active.expiresAt <= Date.now()) return undefined;
			return active;
		},
		...(first.identity ? { identity: first.identity } : {}),
		...(first.starter ? { starter: first.starter } : {}),
		expired: lapsed.signal,
		async renew(next) {
			if (next) credential = next;
			if (stopped) return;
			await inFlight;
			if (!stopped) await runRenew();
		},
		refreshOnUnauthorized() {
			if (stopped) return;
			let now = Date.now();
			if (now - lastUnauthorized < unauthorizedCooldownMs) return;
			lastUnauthorized = now;
			background("renew a git proxy token after 401", () => runRenew());
		},
		secrets: () => [...seen],
		revokeNow() {
			stopped = true;
			clearTimeout(timer);
			clearTimeout(expiry);
			active = undefined;
			asking.abort();
		},
		async stop() {
			stopped = true;
			clearTimeout(timer);
			clearTimeout(expiry);
			active = undefined;
			asking.abort();
			await inFlight?.catch(() => {});
		},
	};
}
