import type { Router } from "./router";

export type ReadinessStatus = "standby" | "starting" | "ready" | "draining";

export type HandoverHealthStatus = "standby" | "starting" | "ready" | "steady" | "draining";

/** How long after `started()` `/api/health/handover` stays `200 ready` so late pre-connects land. */
export const HANDOVER_GRACE_MS = 2_000;

/**
 * Whether this process may be sent traffic.
 *
 * It starts in `standby` when it waits beside another process for the writer lease, is
 * `starting` once it holds the lease, and is ready only once startup recovery has finished and
 * it still holds the lease. Never ready again once a drain has begun: a replacement waits for
 * exactly this process to let go.
 */
export class Readiness {
	readonly #holdsLease: () => boolean;
	readonly #now: () => number;
	readonly #handoverGraceMs: number;
	#standby: boolean;
	#started = false;
	#startedAt: number | undefined;
	#draining = false;
	#refused = 0;

	constructor(
		holdsLease: () => boolean,
		options: { standby?: boolean; handoverGraceMs?: number; now?: () => number } = {},
	) {
		this.#holdsLease = holdsLease;
		this.#standby = options.standby === true;
		this.#handoverGraceMs = options.handoverGraceMs ?? HANDOVER_GRACE_MS;
		this.#now = options.now ?? (() => performance.now());
	}

	/** The process holds the writer lease: it is no longer waiting for it. */
	acquired(): void {
		this.#standby = false;
	}

	/** Startup recovery has finished. */
	started(): void {
		this.#started = true;
		this.#startedAt ??= this.#now();
	}

	/** A drain has begun. Irreversible, because the process is on its way out. */
	draining(): void {
		this.#draining = true;
	}

	status(): ReadinessStatus {
		if (this.#draining) return "draining";
		if (this.#standby) return "standby";
		return this.#started && this.#holdsLease() ? "ready" : "starting";
	}

	/**
	 * Whether this process accepts pre-connected `/ws/handover` upgrades: `standby` and `starting`
	 * slots return `200` (holding upgrades until ready), and a freshly ready slot stays `200` for
	 * `handoverGraceMs` so late pre-connects succeed; steady-state writers (`steady`) and `draining`
	 * slots return `503` so `/ws/handover` routes only to the incoming slot.
	 */
	handoverStatus(): HandoverHealthStatus {
		let current = this.status();
		if (current !== "ready") return current;
		let elapsed = this.#startedAt === undefined ? Infinity : this.#now() - this.#startedAt;
		return elapsed <= this.#handoverGraceMs ? "ready" : "steady";
	}

	/**
	 * Answers one readiness check. A check answered not ready once a drain has begun is counted:
	 * zero in the window between readiness going off and the listener stopping means no proxy
	 * checks readiness actively.
	 */
	check(): ReadinessStatus {
		let status = this.status();
		if (status === "draining") this.#refused++;
		return status;
	}

	/** How many readiness checks were answered not ready since the drain began. */
	get refusedWhileDraining(): number {
		return this.#refused;
	}
}

function answer(request: Request, status: number, word: string): Response {
	return new Response(request.method === "HEAD" ? null : word, {
		status,
		headers: { "cache-control": "no-store", "content-type": "text/plain; charset=utf-8" },
	});
}

/**
 * `GET /api/health/live` answers while the process runs, with the word `standby` while it waits
 * for the writer lease and `live` otherwise, and `GET /api/health/ready` says whether it may be
 * sent traffic. Both are unauthenticated and say one word, nothing else. With `held`,
 * `GET /api/health/credentials` says how many renewals this process holds while Key Vault doesn't
 * answer, and how long the oldest has waited (`KeyVaultHold`): counts alone, so an operator sees an
 * outage's hold during a retirement.
 */
export function registerHealthRoutes(
	router: Router,
	readiness: Readiness,
	held?: () => { count: number; oldestSeconds: number },
): void {
	let live = (request: Request) =>
		answer(request, 200, readiness.status() === "standby" ? "standby" : "live");
	let ready = (request: Request) => {
		let status = readiness.check();
		return answer(request, status === "ready" ? 200 : 503, status);
	};
	let handover = (request: Request) => {
		let status = readiness.handoverStatus();
		return answer(
			request,
			status === "standby" || status === "starting" || status === "ready" ? 200 : 503,
			status,
		);
	};
	for (let method of ["GET", "HEAD"]) {
		router.on(method, "/api/health/live", live);
		router.on(method, "/api/health/ready", ready);
		router.on(method, "/api/health/handover", handover);
	}
	if (held) {
		router.on(
			"GET",
			"/api/health/credentials",
			() =>
				Response.json({ heldForKeyVault: held() }, { headers: { "cache-control": "no-store" } }),
		);
	}
}
