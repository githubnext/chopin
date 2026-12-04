/**
 * Planner credentials for paired machines.
 *
 * A paired machine asks for a short-lived credential naming one document, and
 * hands it to a Planner backend command, which attaches over `/api/v1/agent`
 * with it instead of a GitHub bearer. The machine's owner then holds the
 * document's Planner through a delegated login whose GitHub token is the
 * machine's own, so no browser sign-in is needed and signing out of one does
 * not release it. Revoking the machine, or GitHub refusing its authorization,
 * ends that login, which closes its links at once.
 *
 * A teammate's Planner on the machine (a guest launch: its credential names
 * the person whose request placed it there) is held by that person instead,
 * through a delegated login whose GitHub token is their own live sign-in here.
 * Nothing of the machine's owner reaches it: not their grant, nor their name.
 * Their signing out, or losing admission, ends that login.
 */

import { createHash, randomBytes } from "node:crypto";

import { ownOrigin } from "../../auth/config";
import { MachineError, sameToken } from "../../auth/machines";
import { documentUrl } from "../../channels/document-url";
import { GitHubError, GitHubTokenError } from "../../github/client";
import { locateDocument } from "../../mcp/hosted";
import { machineUser } from "../../storage/model";
import { storedMachineMay } from "../../experiments/machine-may";

import type { HostedAuth } from "../../auth/routes";
import type { MachineMay } from "../../experiments/machine-may";
import type { Repository } from "../../github/client";
import type { ChannelRecord, StoredMachine } from "../../storage/model";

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
		/**
		 * The one gate every credential a machine is handed, and every use of a live one, passes
		 * (`MachineMay`): a pool machine holds a Planner only while it is that document's runner, and
		 * never once it is spent. Without it, storage alone decides (`storedMachineMay`).
		 */
		machineMay?: MachineMay;
	};

/**
 * What a redeemed credential lets a link do: be `machine`'s Planner for one document, held by its
 * owner, or by `requester` for a teammate's Planner there.
 */
export type MachineGrant = { machine: StoredMachine; channelId: string; requester?: string };

/**
 * The owner a machine's own Planner is held by. A pool machine has none: its Planners are always
 * someone's, held by their requester, so one without is refused for good.
 */
function ownerOf(machine: StoredMachine): string {
	let owner = machineUser(machine);
	if (owner === undefined) {
		throw new GitHubTokenError(
			"A pool machine's Planner runs only for whom it was placed.",
			401,
			true,
		);
	}
	return owner;
}

/** Who a machine's Planner is held by: its owner, or a teammate's Planner's requester. */
type Holder = Pick<MachineGrant, "machine" | "requester">;

function digest(token: string): Uint8Array {
	return new Uint8Array(createHash("sha256").update(token).digest());
}

export class MachinePlanners {
	#auth: MachinePlannerAuth;
	/** The one gate a machine passes for its Planner's credential and on every use of its link. */
	#machineMay: MachineMay;
	/**
	 * The login each machine's links attach through now, while it is created or once it is: its
	 * owner's under the machine's id, and each teammate's whose Planner it runs under `#key`.
	 */
	#logins = new Map<string, Promise<string>>();
	/** Every login created for each machine that may still be live, all ended with the machine. */
	#delegated = new Map<string, Set<string>>();

	constructor(auth: MachinePlannerAuth) {
		this.#auth = auth;
		this.#machineMay = auth.machineMay ?? storedMachineMay(auth.storage.machines);
		auth.machines.issuer({
			name: "Planner credentials and logins",
			ended: machineId =>
				this.#withdraw(
					machineId,
					() => this.#auth.storage.plannerCredentials.deleteForMachine(machineId),
				),
			replaced: machine =>
				this.#withdraw(
					machine.id,
					() => this.#auth.storage.plannerCredentials.deleteReplaced(machine.id, machine.tokenHash),
				),
		});
	}

	#now(): number {
		return (this.#auth.clock ?? (() => new Date()))().getTime();
	}

	/**
	 * A credential for `machine` to attach as `channelId`'s Planner, while the machine may hold it
	 * (`machineMay`). Only its digest is kept, in storage and written before the credential is handed
	 * out, so a process that starts after a restart accepts it while it lasts, and only while the
	 * machine token `machine` was read with is still its token.
	 */
	async issue(
		machine: StoredMachine,
		channelId: string,
		requester?: string,
	): Promise<{ token: string; expiresAt: number }> {
		let holder = requester ?? machineUser(machine);
		if (!await this.#machineMay(machine, "planner-credential", channelId, holder)) {
			throw new MachineError("machine-revoked");
		}
		let now = this.#now();
		await this.#auth.storage.plannerCredentials.deleteExpired(
			new Date(now - PLANNER_CREDENTIAL_KEPT_MS),
		);
		let token = PREFIX + randomBytes(32).toString("base64url");
		let expiresAt = now + PLANNER_CREDENTIAL_MS;
		let stored = await this.#auth.storage.plannerCredentials.put({
			digest: digest(token),
			machineId: machine.id,
			channelId,
			expiresAt: new Date(expiresAt),
			...(requester === undefined ? {} : { requester }),
			machineTokenHash: machine.tokenHash,
		});
		if (!stored) throw new MachineError("machine-revoked");
		return { token, expiresAt };
	}

	/**
	 * Forgets every credential `machineId` holds for `channelId`, so a backend Chopin stopped there
	 * cannot attach again with one; the machine's next credential request is answered as usual.
	 */
	async withdraw(machineId: string, channelId: string): Promise<void> {
		await this.#auth.storage.plannerCredentials.deleteForMachine(machineId, channelId);
	}

	/** Whether a bearer is shaped as a Planner credential rather than a GitHub token. */
	static claims(token: string): boolean {
		return token.startsWith(PREFIX);
	}

	/**
	 * The live machine and document an unexpired credential names; throws `MachineError`. Until it
	 * expires a credential may open links again, so a backend can reattach after a dropped socket.
	 */
	async redeem(token: string): Promise<MachineGrant | undefined> {
		let issued = TOKEN.test(token)
			? await this.#auth.storage.plannerCredentials.find(digest(token), new Date(this.#now()))
			: undefined;
		if (!issued) return undefined;
		let requester = issued.requester === undefined ? {} : { requester: issued.requester };
		let machine = await this.current({
			machine: {
				id: issued.machineId,
				...issued.machineTokenHash ? { tokenHash: issued.machineTokenHash } : {},
			} as StoredMachine,
			channelId: issued.channelId,
			...requester,
		});
		return { machine, channelId: issued.channelId, ...requester };
	}

	/**
	 * The machine as stored now, once it is still paired and authorized, its token is still the one
	 * the holder's credential was handed out under (`holder.machine.tokenHash`), and whoever holds
	 * its Planner still may: its owner, who still passes admission with the machine's own token, or
	 * a teammate's Planner's requester, who still has a live sign-in here (which is rechecked for
	 * admission as every sign-in is). A pool machine has no owner and no token of its own: only a
	 * requester's Planner runs there, and only while the machine is that document's runner (one a
	 * copy was stopped on, or that is spent, never attaches or revalidates again). Otherwise throws
	 * `MachineError`, or a terminal `GitHubTokenError` (401) when the requester has no sign-in.
	 */
	async current(holder: MachineGrant): Promise<StoredMachine> {
		let stored = await this.#auth.machines.current(holder.machine.id);
		if (!sameToken(stored, holder.machine.tokenHash)) throw new MachineError("machine-revoked");
		let requester = holder.requester ?? machineUser(stored);
		if (!await this.#machineMay(stored, "planner-link", holder.channelId, requester)) {
			throw new MachineError("machine-revoked");
		}
		if (machineUser(stored) === undefined) {
			if (holder.requester === undefined) throw new MachineError("machine-revoked");
		} else {
			// The owner still passing admission keeps the machine paired, whoever's Planner it runs:
			// the owner's own grant asks for the owner alone, never for the teammate.
			await this.#auth.machines.access(stored);
		}
		if (holder.requester !== undefined) await this.#signIn(holder.requester);
		return stored;
	}

	/**
	 * A sign-in ended (signed out, expired, or no longer admitted): each teammate's Planner held
	 * through a login delegated from a requester's sign-in ends with their last one, and its links
	 * close at once, rather than hold their token until it would be renewed.
	 */
	async signInEnded(sessionId: string): Promise<void> {
		if ([...this.#delegated.values()].some(ids => ids.has(sessionId))) return;
		let requesters = new Set<string>();
		for (let key of this.#logins.keys()) {
			let at = key.indexOf("\u0000");
			if (at >= 0) requesters.add(key.slice(at + 1));
		}
		for (let requester of requesters) {
			if (await this.#auth.sessions.forUser(requester)) continue;
			for (let [key, login] of this.#logins) {
				if (!key.endsWith(`\u0000${requester}`)) continue;
				this.#logins.delete(key);
				let id = await login.catch(() => undefined);
				if (id) await this.#end(key.slice(0, key.indexOf("\u0000")), id);
			}
		}
	}

	/**
	 * The GitHub token of `userId`'s own live sign-in here, renewed through that sign-in when it is
	 * `rejected`; a terminal refusal when they have none, which ends what rests on it.
	 */
	async #signIn(userId: string, rejected?: string): Promise<{ token: string; expiresAt: Date }> {
		let live = await this.#auth.sessions.forUser(userId);
		if (!live) {
			let user = await this.#auth.storage.users.get(userId);
			throw new GitHubTokenError(signedOut(user?.login ?? userId), 401, true);
		}
		if (live.access.token !== rejected) return live.access;
		let renewed = await this.#auth.sessions.use(live, async token => {
			if (token === rejected) throw new GitHubError("GitHub refused the sign-in's token", 401);
			return token;
		});
		return { token: renewed.value, expiresAt: renewed.authenticated.access.expiresAt };
	}

	/**
	 * One idempotent GitHub read as whoever holds the machine's Planner: with the machine's own
	 * token for its owner, with a teammate's own live sign-in for theirs.
	 */
	async #use<T>(holder: Holder, operation: (token: string) => Promise<T>): Promise<T> {
		if (holder.requester === undefined) return this.#auth.machines.use(holder.machine, operation);
		let live = await this.#auth.sessions.forUser(holder.requester);
		if (!live) {
			let user = await this.#auth.storage.users.get(holder.requester);
			throw new GitHubTokenError(signedOut(user?.login ?? holder.requester), 401, true);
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

	/**
	 * The document a locator names, read as whoever holds the machine's Planner: with the machine's
	 * own GitHub token, or a teammate's own sign-in.
	 */
	locate(holder: Holder, document: string) {
		let userId = holder.requester ?? ownerOf(holder.machine);
		return this.#use(holder, async token => {
			let user = await this.#auth.storage.users.get(userId);
			return locateDocument(this.#auth, {
				oauthToken: token,
				user: { id: userId, login: user?.login ?? userId, avatarUrl: "" },
			}, document);
		});
	}

	/**
	 * The login `machine`'s Planner owns documents through, or undefined when machines hold no
	 * GitHub credentials of their own (AUTH_MODE=local) and must borrow a browser sign-in: its
	 * owner's, or, for a teammate's Planner there, its requester's own.
	 */
	async login(holder: Holder): Promise<string | undefined> {
		if (!this.#auth.machines.durable) return undefined;
		let { machine } = holder;
		let key = this.#key(holder);
		for (let existing; (existing = this.#logins.get(key));) {
			let id = await existing.catch(() => undefined);
			// Another call replaced it while this one waited: share that one, never create a second.
			if (this.#logins.get(key) !== existing) continue;
			if (id && this.#auth.sessions.isLive(id)) return id;
			this.#logins.delete(key);
			if (id) void this.#end(machine.id, id);
			break;
		}
		let created = this.#delegate(holder);
		this.#logins.set(key, created);
		void created.catch(() => {
			if (this.#logins.get(key) === created) this.#logins.delete(key);
		});
		return created;
	}

	#key(holder: Holder): string {
		return holder.requester === undefined
			? holder.machine.id
			: `${holder.machine.id}\u0000${holder.requester}`;
	}

	async #delegate({ machine, requester }: Holder): Promise<string> {
		let id = requester !== undefined
			? await this.#auth.sessions.delegate(requester, rejected => this.#signIn(requester, rejected))
			: await this.#auth.sessions.delegate(ownerOf(machine), async rejected => {
				try {
					return await this.#auth.machines.access(
						await this.#auth.machines.current(machine.id),
						rejected,
					);
				} catch (error) {
					if (error instanceof MachineError) throw new GitHubTokenError(error.code, 401, true);
					throw error;
				}
			});
		let delegated = this.#delegated.get(machine.id) ?? new Set();
		this.#delegated.set(machine.id, delegated.add(id));
		return id;
	}

	/**
	 * A machine ended (revoked, or to be authorized again), or its token was replaced: the
	 * credentials it was handed go (`withdraw`: all of them, or those its replaced token was), and
	 * every login its links attach through ends, closing them, those still being made included; a
	 * link of a credential it is handed later attaches again.
	 */
	async #withdraw(machineId: string, withdraw: () => Promise<unknown>): Promise<void> {
		let current = [...this.#logins].filter(([key]) =>
			key === machineId || key.startsWith(`${machineId}\u0000`)
		);
		for (let [key] of current) this.#logins.delete(key);
		try {
			await withdraw();
		} catch (error) {
			console.error("[agent] withdrawing a machine's Planner credentials failed:", error);
		}
		await Promise.all(current.map(([, login]) => login.catch(() => undefined)));
		let delegated = this.#delegated.get(machineId) ?? new Set<string>();
		this.#delegated.delete(machineId);
		await Promise.all([...delegated].map(id => this.#end(machineId, id)));
	}

	async #end(machineId: string, id: string): Promise<void> {
		this.#delegated.get(machineId)?.delete(id);
		try {
			await this.#auth.sessions.end(id);
		} catch (error) {
			console.error("[agent] ending a machine's Planner login failed:", error);
		}
	}
}

/** Why a teammate's Planner can't be held now: its requester has no live sign-in here. */
export function signedOut(login: string): string {
	return `@${login} isn't signed in to Chopin now, so their Planner can't run on this machine.`;
}
