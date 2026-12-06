/** How soon a revocation GitHub didn't answer is tried again, at first. */
const RETRY_MS = 5_000;
/** The longest wait between revocations GitHub keeps not answering. */
const RETRY_MAX_MS = 5 * 60_000;
/**
 * How far this process's clock may run behind GitHub's: a token past its expiry here counts as
 * possibly live for this long more (`settled`).
 */
export const TOKEN_CLOCK_MARGIN_MS = 5 * 60_000;

/** A GitHub App installation token handed to a paired machine, and what it was for. */
export type IssuedToken = {
	token: string;
	/** When GitHub lets it lapse, in ms. */
	expiresAt: number;
	machineId: string;
	/**
	 * The hash of the machine token it was asked for with: replacing that token revokes it. None on
	 * one asked for before machine tokens were replaced.
	 */
	tokenHash?: Uint8Array;
	/** The run it was for; a Planner's names none. */
	run?: string;
	/** The document of that run, when it is a build's. */
	document?: string;
	/** The document whose Planner it was for on that machine, when the Planner named it. */
	planner?: string;
	/** The requester of that Planner, when it is a teammate's: none for the machine's owner's own. */
	requester?: string;
	/**
	 * Whom Chopin vouched for when it minted it, whose admission it rests on: a run's starter, or a
	 * teammate's Planner's requester. None for the machine's owner's own Planner, which rests on the
	 * machine.
	 */
	user?: string;
	/**
	 * When what it was minted on was decided, in ms: the check that Chopin still admits `user`, so an
	 * end of theirs GitHub sent after that check revokes it, however long the mint took. When it was
	 * kept here, without one.
	 */
	issuedAt?: number;
};

/** What a token is for, as the ends that revoke it name it: all of an issued token but itself. */
export type TokenFor = Omit<IssuedToken, "token" | "expiresAt">;

export type IssuedTokens = ReturnType<typeof issuedTokens>;

/**
 * The GitHub App installation tokens this process handed paired machines that may still be valid,
 * each revoked at GitHub (with itself) as soon as what it was for is over: its run ended, as a
 * person's Stop, a finished build or a failed one ends it, its Planner left the machine, or its
 * machine was revoked. A revocation
 * GitHub doesn't answer is tried again until the token expires. Tokens are kept in memory only:
 * one that outlives a restart lapses within the hour GitHub gives it, which is better than keeping
 * tokens where anything reading storage could use them.
 *
 * A token is added in the same step its mint returns, before anything is awaited, so an end that
 * comes after always finds it; one minted for a run that ended meanwhile is revoked by the mint
 * itself (`revoke`), which checks the run again once the token is kept.
 */
export function issuedTokens(options: {
	revoke: (token: string) => Promise<void>;
	/** Whether a run is still live, so the tokens issued for it are still needed. */
	live: (run: string, document: string | undefined) => Promise<boolean>;
	/**
	 * Whether a machine is still paired and authorized, as storage says, and `tokenHash`, the token a
	 * token was asked for with, still its token.
	 */
	machineLive?: (machineId: string, tokenHash: Uint8Array | undefined) => Promise<boolean>;
	retryMs?: number;
}) {
	let held = new Map<string, IssuedToken>();
	/** Tokens whose revocation started and GitHub hasn't confirmed, each until it does or it expires. */
	let revokingNow = new Set<IssuedToken>();
	/**
	 * Tokens past their expiry on this process's clock, neither kept nor confirmed revoked, until
	 * `TOKEN_CLOCK_MARGIN_MS` later: GitHub's clock may not have reached their expiry yet.
	 */
	let lapsing = new Set<IssuedToken>();
	/** What tokens about to be handed out are for, each noting whether it ended meanwhile (`watch`). */
	let watched = new Set<{ item: TokenFor; ended: boolean }>();
	let retryMs = options.retryMs ?? RETRY_MS;
	let prune = () => {
		let now = Date.now();
		for (let [token, item] of held) {
			if (item.expiresAt > now) continue;
			held.delete(token);
			lapsing.add(item);
		}
		for (let item of lapsing) {
			if (item.expiresAt + TOKEN_CLOCK_MARGIN_MS <= now) lapsing.delete(item);
		}
	};
	let revoking = async (item: IssuedToken) => {
		held.delete(item.token);
		revokingNow.add(item);
		let confirmed = false;
		try {
			for (let attempt = 0; Date.now() < item.expiresAt; attempt++) {
				try {
					await options.revoke(item.token);
					confirmed = true;
					return;
				} catch {
					let wait = Math.min(retryMs * 2 ** attempt, RETRY_MAX_MS, item.expiresAt - Date.now());
					await new Promise(resolve => setTimeout(resolve, Math.max(wait, 0)).unref?.());
				}
			}
		} finally {
			revokingNow.delete(item);
			// Not confirmed: it ended by its expiry, as this process's clock tells it.
			if (!confirmed) lapsing.add(item);
		}
	};
	let revokeAll = (which: (item: TokenFor) => boolean) => {
		for (let watch of watched) if (which(watch.item)) watch.ended = true;
		for (let item of held.values()) if (which(item)) void revoking(item);
	};
	let ended = (run: string) => revokeAll(item => item.run === run);
	let endedOn = (run: string, machineId: string) =>
		revokeAll(item => item.run === run && item.machineId === machineId);
	let machineRevoked = (machineId: string) => revokeAll(item => item.machineId === machineId);
	let tokenReplaced = (machine: { id: string; tokenHash: Uint8Array }) =>
		revokeAll(item =>
			item.machineId === machine.id
			&& !(item.tokenHash && Buffer.from(item.tokenHash).equals(Buffer.from(machine.tokenHash)))
		);
	let plannerEnded = (machineId: string, documentId: string) =>
		revokeAll(item => item.machineId === machineId && item.planner === documentId);
	let userEnded = (userId: string, before?: Date) =>
		revokeAll(item =>
			item.user === userId && (!before || (item.issuedAt ?? 0) <= before.getTime())
		);
	return {
		/**
		 * Keeps a token just minted, at once, so an end that comes after it finds it. A Planner's token
		 * for another requester than the one before on that machine revokes that one's: a Planner holds
		 * only one requester's tokens on a machine at a time, its current requester's.
		 */
		add(item: IssuedToken) {
			prune();
			if (item.planner !== undefined) {
				revokeAll(other =>
					other.machineId === item.machineId && other.planner === item.planner
					&& other.requester !== item.requester
				);
			}
			held.set(item.token, { ...item, issuedAt: item.issuedAt ?? Date.now() });
		},
		/**
		 * Whether `token` is still kept: added, and not revoked since by an end of what it was for (its
		 * run, its Planner on the machine, its machine, the machine's token, its person) or by `revoke`.
		 */
		kept(token: string): boolean {
			return held.has(token);
		},
		/**
		 * Watches what a token about to be handed out is for, from now until `stop`: an end that would
		 * revoke a token kept for it marks it `ended`, and revokes nothing. Asked with nothing awaited
		 * between the answer and handing the token out, it covers every end this process hears from
		 * the call on.
		 */
		watch(item: TokenFor): { ended(): boolean; stop(): void } {
			let watch = { item, ended: false };
			watched.add(watch);
			return {
				ended: () => watch.ended,
				stop: () => {
					watched.delete(watch);
				},
			};
		},
		/**
		 * Whether every token this process handed `machineId` has ended as far as it knows: none kept,
		 * none whose revocation GitHub hasn't confirmed, and none that ended only by its expiry less
		 * than `TOKEN_CLOCK_MARGIN_MS` ago. Only what this process minted: a token another process
		 * minted is not known here.
		 */
		settled(machineId: string): boolean {
			prune();
			for (let item of [...held.values(), ...revokingNow, ...lapsing]) {
				if (item.machineId === machineId) return false;
			}
			return true;
		},
		/** Revokes one token now, as one minted for a run that ended meanwhile. */
		revoke(token: string) {
			let item = held.get(token);
			if (item) void revoking(item);
		},
		/** Revokes every token issued for `run`, which has ended. */
		ended,
		/** Revokes the tokens issued for `run` on a machine it was taken from, and no other's. */
		endedOn,
		/** Revokes every token issued to a machine that was revoked, its Planner's too. */
		machineRevoked,
		/** Revokes every token a machine asked for with a token other than the one it has now. */
		tokenReplaced,
		/** Revokes every token issued to a document's Planner on a machine it has left. */
		plannerEnded,
		/**
		 * Revokes every token minted on the word of a person Chopin no longer vouches for: GitHub
		 * refused their authorization, or they are no longer admitted; with `before`, only those minted
		 * by then.
		 */
		userEnded,
		/**
		 * Asks whether each run tokens were issued for, of `document` when it is named, is still live,
		 * and revokes the tokens of each that is not. Without `document`, also asks whether each
		 * machine they went to is still paired, with the token they were asked for with still its
		 * token, and revokes those of one that is not, should its end or its token's replacement have
		 * gone unheard. A run or machine that can't be asked about now is kept.
		 */
		async check(document?: string) {
			prune();
			let runs = new Map<string, string | undefined>();
			for (let item of held.values()) {
				if (item.run !== undefined && (document === undefined || item.document === document)) {
					runs.set(item.run, item.document);
				}
			}
			for (let [run, of] of runs) {
				if (!await options.live(run, of).catch(() => true)) ended(run);
			}
			let machineLive = options.machineLive;
			if (document !== undefined || !machineLive) return;
			let asked = new Map<string, IssuedToken[]>();
			for (let item of held.values()) {
				let key = `${item.machineId}\u0000${
					item.tokenHash ? Buffer.from(item.tokenHash).toString("hex") : ""
				}`;
				asked.set(key, [...asked.get(key) ?? [], item]);
			}
			for (let items of asked.values()) {
				let [first] = items;
				if (await machineLive(first!.machineId, first!.tokenHash).catch(() => true)) continue;
				for (let item of items) void revoking(item);
			}
		},
	};
}
