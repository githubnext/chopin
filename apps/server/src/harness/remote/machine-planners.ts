/**
 * Planner credentials for pool machines.
 *
 * A pool machine asks for a short-lived credential naming one document, and
 * hands it to a Planner backend command, which attaches over `/api/v1/agent`
 * with it instead of a GitHub bearer. The person whose request placed the
 * Planner there holds the document's Planner through a login delegated from
 * their own live sign-in here. No machine holds a GitHub authorization of its
 * own, and a person's own machine runs no Planner. A turn running when they
 * sign out of the browser finishes on that sign-in (`Sessions.forWork`), and
 * then the Planner ends with it. Signing out everywhere, losing admission or
 * GitHub refusing them ends that login at once, as revoking the machine does,
 * which closes its links.
 */

import { createHash, randomBytes } from "node:crypto";

import { ownOrigin } from "../../auth/config";
import { signedOutSince, signOutGeneration } from "../../auth/session";
import { MachineError, sameToken } from "../../auth/machines";
import { documentUrl } from "../../channels/document-url";
import { GitHubError, GitHubTokenError } from "../../github/client";
import { locateDocument } from "../../mcp/hosted";

import type { HostedAuth } from "../../auth/routes";
import type { MachineMay } from "../../experiments/machine-may";
import type { Repository } from "../../github/client";
import type { ChannelRecord, Lease, StoredMachine } from "../../storage/model";

/** How long a Planner credential can open a link; an open link no longer depends on it. */
export const PLANNER_CREDENTIAL_MS = 15 * 60_000;
/**
 * How long an expired Planner credential's row is kept: as long as anything a launch was given
 * lasts (its GitHub token's hour), so a starting server still finds a pool Planner whose copy may
 * hold its repository login or token, and ends that copy before the Planner starts elsewhere.
 */
export const PLANNER_CREDENTIAL_KEPT_MS = 60 * 60_000;
const PREFIX = "chopin_p_";
const TOKEN = /^chopin_p_[A-Za-z0-9_-]{43}$/;

export type MachinePlannerAuth =
	& Pick<HostedAuth, "config" | "machines" | "sessions" | "storage" | "github">
	& {
		clock?: () => Date;
		lease: () => Lease;
		/**
		 * The one gate every credential a machine is handed, and every use of a live one, passes
		 * (`MachineMay`): a pool machine holds a Planner only while it is that document's runner, and
		 * never once it is spent.
		 */
		machineMay: MachineMay;
	};

/**
 * What a redeemed credential lets a link do: be `machine`'s Planner for one document, held by
 * `requester`, whose request placed it there.
 */
export type MachineGrant = { machine: StoredMachine; channelId: string; requester: string };

/** Who a machine's Planner is held by: its requester, and for which document where known. */
type Holder = Pick<MachineGrant, "machine" | "requester"> & { channelId?: string };

type Delegations = {
	logins: Map<string, Promise<string>>;
	delegated: Set<string>;
};

function delegationKey(machineId: string, tokenHash: Uint8Array): string {
	return `${machineId}\u0000${Buffer.from(tokenHash).toString("hex")}`;
}

function digest(token: string): Uint8Array {
	return new Uint8Array(createHash("sha256").update(token).digest());
}

export class MachinePlanners {
	#auth: MachinePlannerAuth;
	/** The one gate a machine passes for its Planner's credential and on every use of its link. */
	#machineMay: MachineMay;
	#delegations = new Map<string, Delegations>();

	constructor(auth: MachinePlannerAuth) {
		this.#auth = auth;
		this.#machineMay = auth.machineMay;
		auth.machines.issuer({
			name: "Planner credentials and logins",
			ended: machineId =>
				this.#withdraw(
					machineId,
					() => auth.storage.plannerCredentials.deleteForMachine(auth.lease(), machineId),
				),
			replaced: (machine, previousTokenHash) =>
				this.#withdraw(
					machine.id,
					() =>
						auth.storage.plannerCredentials.deleteReplaced(
							auth.lease(),
							machine.id,
							machine.tokenHash,
						),
					previousTokenHash,
				),
		});
	}

	#now(): number {
		return (this.#auth.clock ?? (() => new Date()))().getTime();
	}

	/**
	 * The time a Planner credential is stamped and judged by: the database's clock, which every
	 * process sharing storage reads alike, or this process's when storage is kept in it. A process
	 * whose own clock is behind or stepped back then never takes a credential past its expiry.
	 */
	async #storedNow(): Promise<number> {
		let { storage } = this.#auth;
		return storage.now ? (await storage.now()).getTime() : this.#now();
	}

	/**
	 * A credential for `machine` to attach as `channelId`'s Planner, while the machine may hold it
	 * (`machineMay`). Only its digest is kept, in storage and written before the credential is handed
	 * out, so a process that starts after a restart accepts it while it lasts, and only while the
	 * machine token `machine` was read with is still its token. Where it was `authorized` with a
	 * live sign-in of its requester, it counts as handed out when that sign-in was found, and is
	 * stored only while that sign-in still has its cookie and they weren't signed out everywhere
	 * since; otherwise nothing is stored, and their sign-in is asked for again (a terminal
	 * `GitHubTokenError`).
	 */
	async issue(
		machine: StoredMachine,
		channelId: string,
		requester: string,
		authorized?: { at: Date; login: string; generation?: number },
	): Promise<{ token: string; expiresAt: number }> {
		if (!await this.#machineMay(machine, "planner-credential", channelId, requester)) {
			throw new MachineError("machine-revoked");
		}
		let now = await this.#storedNow();
		// The requester's sign-out generation, as of when it counts as handed out: once theirs has
		// grown, it isn't stored, and stands no more, whatever any clock says.
		let generation = authorized?.generation
			?? await signOutGeneration(this.#auth.storage, requester);
		// Forgotten as of the earlier clock, so neither one running ahead forgets a credential early.
		await this.#auth.storage.plannerCredentials.deleteExpired(
			new Date(Math.min(now, this.#now()) - PLANNER_CREDENTIAL_KEPT_MS),
		);
		let token = PREFIX + randomBytes(32).toString("base64url");
		let expiresAt = now + PLANNER_CREDENTIAL_MS;
		let createdAt = authorized?.at ?? new Date(now);
		let stored = await this.#auth.storage.plannerCredentials.put({
			digest: digest(token),
			machineId: machine.id,
			channelId,
			expiresAt: new Date(expiresAt),
			requester,
			machineTokenHash: machine.tokenHash,
			createdAt,
			signOutGeneration: generation,
		}, authorized?.login);
		let login = !stored && authorized
			? await this.#auth.storage.sessions.get(authorized.login, new Date(now))
			: undefined;
		if (
			!stored
			&& (await signedOutSince(this.#auth.storage, requester, createdAt, generation)
				|| authorized && (!login || login.signedOutAt))
		) {
			let user = await this.#auth.storage.users.get(requester);
			throw new GitHubTokenError(
				signedOut(user?.login ?? requester, this.#auth.config.origin),
				401,
				true,
			);
		}
		if (!stored) throw new MachineError("machine-revoked");
		return { token, expiresAt };
	}

	/**
	 * Forgets every credential `machineId` holds for `channelId`, so a backend Chopin stopped there
	 * cannot attach again with one; the machine's next credential request is answered as usual.
	 */
	async withdraw(machineId: string, channelId: string): Promise<void> {
		let { storage, lease } = this.#auth;
		await storage.plannerCredentials.deleteForMachine(lease(), machineId, channelId);
	}

	/** Whether a bearer is shaped as a Planner credential rather than a GitHub token. */
	static claims(token: string): boolean {
		return token.startsWith(PREFIX);
	}

	/**
	 * The live machine and document an unexpired credential names; throws `MachineError`. Until it
	 * expires a credential may open links again, so a backend can reattach after a dropped socket.
	 * One that names nobody was a person's own machine's, which runs no Planner now.
	 */
	async redeem(token: string): Promise<MachineGrant | undefined> {
		let issued = TOKEN.test(token)
			? await this.#auth.storage.plannerCredentials.find(
				digest(token),
				// Judged on storage's own clock in the read, where it has one.
				this.#auth.storage.now ? undefined : new Date(this.#now()),
			)
			: undefined;
		if (!issued?.requester) return undefined;
		let { requester } = issued;
		let machine = await this.current({
			machine: {
				id: issued.machineId,
				...issued.machineTokenHash ? { tokenHash: issued.machineTokenHash } : {},
			} as StoredMachine,
			channelId: issued.channelId,
			requester,
		});
		return { machine, channelId: issued.channelId, requester };
	}

	/**
	 * The machine as stored now, once it is still paired, its token is still the one the holder's
	 * credential was handed out under (`holder.machine.tokenHash`), and whoever holds its Planner
	 * still may: its requester, who still has a live sign-in here (which is rechecked for admission
	 * as every sign-in is), and only while the machine is that document's runner (one a copy was
	 * stopped on, or that is spent, never attaches or revalidates again). No machine holds a GitHub
	 * authorization of its own, so a Planner rests on its person's sign-in alone. Otherwise throws
	 * `MachineError`, or a terminal `GitHubTokenError` (401) when its person has no sign-in.
	 */
	async current(holder: MachineGrant): Promise<StoredMachine> {
		let stored = await this.#currentMachine(holder.machine);
		let person = holder.requester;
		if (!await this.#machineMay(stored, "planner-link", holder.channelId, person)) {
			throw new MachineError("machine-revoked");
		}
		await this.#signIn(person, undefined, holder.channelId);
		return stored;
	}

	async #currentMachine(machine: StoredMachine): Promise<StoredMachine> {
		let stored = await this.#auth.machines.current(machine.id);
		if (!sameToken(stored, machine.tokenHash)) throw new MachineError("machine-revoked");
		return stored;
	}

	/**
	 * A sign-in ended (signed out, expired, or no longer admitted): each Planner held through a login
	 * delegated from a requester's sign-in ends with their last one, and its links close at once,
	 * rather than hold their token until it would be renewed.
	 */
	async signInEnded(sessionId: string): Promise<void> {
		let groups = [...this.#delegations.values()];
		if (groups.some(group => group.delegated.has(sessionId))) return;
		let requesters = new Set(groups.flatMap(group => [...group.logins.keys()]));
		for (let requester of requesters) {
			if (await this.#auth.sessions.forUser(requester)) continue;
			for (let group of this.#delegations.values()) {
				let login = group.logins.get(requester);
				if (!login) continue;
				group.logins.delete(requester);
				let id = await login.catch(() => undefined);
				if (id) await this.#end(group, id);
			}
		}
	}

	/**
	 * The GitHub token of `userId`'s own live sign-in here, renewed through that sign-in when it is
	 * `rejected`; a terminal refusal when they have none, which ends what rests on it. For the
	 * Planner of `channelId`, a sign-in they signed out of while its turn rested on it serves that
	 * turn until it ends (`Sessions.forWork`).
	 */
	async #signIn(
		userId: string,
		rejected?: string,
		channelId?: string,
	): Promise<{ token: string; expiresAt: Date }> {
		let live = await this.#login(userId, channelId);
		if (!live) {
			let user = await this.#auth.storage.users.get(userId);
			throw new GitHubTokenError(
				signedOut(user?.login ?? userId, this.#auth.config.origin),
				401,
				true,
			);
		}
		if (live.access.token !== rejected) return live.access;
		let renewed = await this.#auth.sessions.use(live, async token => {
			if (token === rejected) throw new GitHubError("GitHub refused the sign-in's token", 401);
			return token;
		});
		return { token: renewed.value, expiresAt: renewed.authenticated.access.expiresAt };
	}

	/** The sign-in `userId`'s Planner of `channelId` runs on (`#signIn`). */
	#login(userId: string, channelId: string | undefined) {
		return channelId === undefined
			? this.#auth.sessions.forUser(userId)
			: this.#auth.sessions.forWork(userId, { document: channelId });
	}

	/** One idempotent GitHub read as whoever holds the machine's Planner, with their own sign-in. */
	async #use<T>(holder: Holder, operation: (token: string) => Promise<T>): Promise<T> {
		let person = holder.requester;
		let live = await this.#login(person, holder.channelId);
		if (!live) {
			let user = await this.#auth.storage.users.get(person);
			throw new GitHubTokenError(
				signedOut(user?.login ?? person, this.#auth.config.origin),
				401,
				true,
			);
		}
		return (await this.#auth.sessions.use(live, operation)).value;
	}

	/**
	 * The document of a credential's grant, `channelId`, when `locator` names it by its id or its
	 * address now, read without asking GitHub for the repository again: its access comes from the
	 * installations of the token of whoever holds the Planner, which are held a while
	 * (`repositoryAccess`), and must be the stored repository's, readable. Undefined when `locator` names it no other way it could be told
	 * without GitHub, so the caller locates it as before; "forbidden" when the machine can't read it.
	 */
	async granted(
		grant: MachineGrant,
		locator: string,
	): Promise<{ channel: ChannelRecord; repository: Repository } | "forbidden" | undefined> {
		let { channelId } = grant;
		let channel = await this.#auth.storage.channels.get(channelId);
		if (!channel) return undefined;
		if (locator !== channel.id) {
			let asked: URL;
			try {
				asked = new URL(locator, this.#auth.config.origin);
			} catch {
				return undefined;
			}
			if (!ownOrigin(this.#auth.config, asked.origin)) return undefined;
			let address = new URL(
				await documentUrl(channel, this.#auth.storage.channels),
				this.#auth.config.origin,
			);
			if (asked.pathname.toLowerCase() !== address.pathname.toLowerCase()) return undefined;
		}
		let repository = await this.#use(
			grant,
			token =>
				this.#auth.github.repositoryAccess(token, channel.repositoryOwner, channel.repositoryName),
		);
		if (!repository?.permissions.pull || repository.id !== channel.repositoryId) {
			return "forbidden";
		}
		return { channel, repository };
	}

	/** The document a locator names, read as whoever holds the machine's Planner, with their sign-in. */
	locate(holder: Holder, document: string) {
		let userId = holder.requester;
		return this.#use(holder, async token => {
			let user = await this.#auth.storage.users.get(userId);
			return locateDocument(this.#auth, {
				oauthToken: token,
				user: { id: userId, login: user?.login ?? userId, avatarUrl: "" },
			}, document);
		});
	}

	/**
	 * The login `machine`'s Planner owns documents through, delegated from its person's own sign-in;
	 * undefined under AUTH_MODE=local, where its link borrows a browser sign-in itself.
	 */
	async login(holder: Holder): Promise<string | undefined> {
		if (!this.#auth.machines.durable) return undefined;
		let { machine, requester } = holder;
		await this.#currentMachine(machine);
		let key = delegationKey(machine.id, machine.tokenHash);
		let group = this.#delegations.get(key);
		if (!group) {
			group = { logins: new Map(), delegated: new Set() };
			this.#delegations.set(key, group);
		}
		let { logins } = group;
		for (let existing; (existing = logins.get(requester));) {
			let id = await existing.catch(() => undefined);
			if (this.#delegations.get(key) !== group) throw new MachineError("machine-revoked");
			if (logins.get(requester) !== existing) continue;
			if (id && this.#auth.sessions.isLive(id)) return id;
			logins.delete(requester);
			if (id) void this.#end(group, id);
			break;
		}
		let scope = group;
		let created = this.#delegate(scope, requester, holder.channelId).then(async id => {
			try {
				await this.#currentMachine(machine);
				if (this.#delegations.get(key) !== scope) throw new MachineError("machine-revoked");
				return id;
			} catch (error) {
				await this.#end(scope, id);
				throw error;
			}
		});
		logins.set(requester, created);
		void created.catch(() => {
			if (logins.get(requester) === created) logins.delete(requester);
		});
		return created;
	}

	async #delegate(group: Delegations, requester: string, channelId?: string): Promise<string> {
		let id = await this.#auth.sessions.delegate(
			requester,
			rejected => this.#signIn(requester, rejected, channelId),
		);
		group.delegated.add(id);
		return id;
	}

	/**
	 * A machine ended (revoked, or spent), or its token was replaced: the
	 * credentials it was handed go (`withdraw`: all of them, or those its replaced token was), and
	 * every login its links attach through ends, closing them, those still being made included; a
	 * link of a credential it is handed later attaches again.
	 */
	async #withdraw(
		machineId: string,
		withdraw: () => Promise<unknown>,
		tokenHash?: Uint8Array,
	): Promise<void> {
		let token = tokenHash && delegationKey(machineId, tokenHash);
		let groups = [...this.#delegations].filter(([key]) =>
			token ? key === token : key.startsWith(`${machineId}\u0000`)
		);
		for (let [key] of groups) this.#delegations.delete(key);
		try {
			await withdraw();
		} catch (error) {
			console.error("[agent] withdrawing a machine's Planner credentials failed:", error);
		}
		await Promise.all(groups.map(async ([, group]) => {
			await Promise.allSettled(group.logins.values());
			await Promise.all([...group.delegated].map(id => this.#end(group, id)));
		}));
	}

	async #end(group: Delegations, id: string): Promise<void> {
		group.delegated.delete(id);
		try {
			await this.#auth.sessions.end(id);
		} catch (error) {
			console.error("[agent] ending a machine's Planner login failed:", error);
		}
	}
}

/**
 * Why a Planner's new turn doesn't start: the person it runs on signed out of Chopin, so only the
 * work that was running then finishes on their sign-in, and where they sign in again to start new
 * work (`origin`, the server's configured one).
 */
export function signedOutOfNewWork(login: string, origin: string): string {
	return `@${login} signed out of Chopin, so their Planner starts no new turn. `
		+ `They can sign in again at ${origin} to start new work.`;
}

/**
 * Why a Planner can't be held now: its requester has no live sign-in here, and where they sign in
 * again (`origin`, the server's configured one).
 */
export function signedOut(login: string, origin: string): string {
	return `@${login} isn't signed in to Chopin now, so their Planner can't run on this machine. `
		+ `They can sign in again at ${origin}.`;
}
