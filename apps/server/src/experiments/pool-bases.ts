import { createHash, randomUUID } from "node:crypto";

import { z } from "zod";

import { signingKeyId } from "../auth/signing-keys";
import { publicKeyFromRaw, trustedKeys, verifySigned } from "./pool-signed";
import { POOL_BUILDER_LIFE_MS } from "./runner-machine";

import type { RunnerOs } from "@chopin/protocol/pool-size";
import type { BuilderLeaseRecord, SnapshotBase } from "../storage/model";
import type { SignedEnvelope, Signer } from "./pool-signed";

/**
 * A repository's base: a clone of it, with its setup done, as the image a Planner's files start
 * from on a pool machine. Bases are built on builders (`runner-machine.ts`), one per builder lease,
 * per repository, OS and pool image (`BaseKey`), and recorded only as the builder's helper signed
 * them for what its lease names.
 */

/** How long a builder lease lasts: its base is recorded only before then, and its builder is let go. */
export const BUILDER_LEASE_MS = POOL_BUILDER_LIFE_MS;
/**
 * How old a repository's current base may be before a Planner's next ask builds it again, in the
 * background, while the current one serves: once a day at most, as a scheduled prebuild runs.
 */
export const BASE_REFRESH_MS = 24 * 60 * 60_000;
/** How long a repository, OS and image waits for another build after one that left no base. */
export const BASE_RETRY_MS = 60 * 60_000;
/**
 * How recently a Planner must have asked for a base for a push to its repository, or the daily pass,
 * to build it again: a repository nobody works in stops being built.
 */
export const BASE_ACTIVE_MS = 7 * 24 * 60 * 60_000;
/**
 * The least time between two builds of a repository, OS and image that pushes ask for: pushes in
 * between are built together by the next, so no repository's pushes take the pool's spare machines.
 */
export const BASE_PUSH_EVERY_MS = 15 * 60_000;

/** A helper's digest of an image: the lowercase hex of a SHA-256. */
const DIGEST = /^[0-9a-f]{64}$/;
/** What a helper's base attestation names, and nothing else but `guestBase` (`attestedBase`). */
const ATTESTED = ["baseId", "digest", "environment", "os", "position", "repository"];
/** A base's kind by the checkpoint of its builder lease the helper attests: its first, or second. */
const KINDS = { 1: "clone-only", 2: "blueprint" } as const;
/** The id the snapshot engine gives a base from its content. */
export const CONTENT_ID = /^base-[0-9a-f]{32}$/;
/** A SHA-256 in lowercase hex. */
export const SHA256 = DIGEST;

/** What a builder's connector says it published: the engine's id of the base and its files' SHA-256. */
export type PublishedBase = { contentId: string; rawSha256: string; compactSha256: string };

/** The most of a published base's descriptor Chopin reads. */
export const BASE_DESCRIPTOR_BYTES = 64 * 1024;

/** The snapshot engine's name of each pool OS, as a base's descriptor names it. */
const PLATFORMS: Record<RunnerOs, string> = { linux: "linux", windows: "win32" };

/** The snapshot engine's descriptor of a published base, `bases/<contentId>.json`: what Chopin checks. */
const baseDescriptor = z.object({
	version: z.literal(1),
	baseId: z.string(),
	os: z.string(),
	imageFormat: z.string(),
	rawSha256: z.string(),
	compactKey: z.string(),
	compactSha256: z.string(),
	compactBytes: z.number().int().nonnegative(),
	repoUrl: z.string(),
	head: z.string(),
});

/**
 * The compact image a published base's descriptor (`text`) names, by its key and size, where the
 * descriptor is the snapshot engine's for exactly what the builder reported and its lease built: the
 * reported id, which the engine derives from the image's format and raw SHA-256; the reported raw and
 * compact SHA-256; the compact image at its content address; and the lease's OS, repository and
 * commit. Else why not.
 */
export function publishedBase(
	text: string,
	published: PublishedBase,
	lease: BuilderLeaseRecord,
): { key: string; bytes: number } | string {
	let parsed;
	try {
		parsed = baseDescriptor.safeParse(JSON.parse(text));
	} catch {
		return "its descriptor isn't JSON";
	}
	if (!parsed.success) return "its descriptor isn't the snapshot engine's";
	let found = parsed.data;
	let id = createHash("sha256").update(`${found.imageFormat}\0${found.rawSha256}`).digest("hex");
	if (found.baseId !== published.contentId || `base-${id.slice(0, 32)}` !== published.contentId) {
		return "its descriptor's id isn't the one reported, from its image";
	}
	if (
		found.rawSha256 !== published.rawSha256 || found.compactSha256 !== published.compactSha256
		|| found.compactKey !== `data/sha256/${found.compactSha256.slice(0, 2)}/${found.compactSha256}`
	) return "its descriptor's files aren't the ones reported";
	if (
		found.os !== PLATFORMS[lease.os]
		|| found.repoUrl !== `https://github.com/${lease.repositoryOwner}/${lease.repositoryName}.git`
		|| found.head !== lease.commit
	) return "its descriptor isn't of what its builder lease builds";
	return { key: found.compactKey, bytes: found.compactBytes };
}

/** What a base is built and used for: a repository, on one OS, from one pool image. */
export type BaseKey = { repositoryId: string; os: RunnerOs; image: string };

/** A repository's owner and name, as Chopin last knew them: what its builder clones it by. */
export type RepositoryName = { owner: string; name: string };

/**
 * A base build asked for, with the repository's name as it was last asked for, and the documents
 * whose Planners have no base to start from meanwhile.
 */
export type BaseWait = {
	key: BaseKey;
	repository: RepositoryName;
	at: number;
	documents: Set<string>;
	/** Not taken before then: a build a push asked for, `BASE_PUSH_EVERY_MS` after the last. */
	notBefore?: number;
	/** Counts the pushes that asked for it, so one during a builder's read of the head is seen. */
	pushes?: number;
	/**
	 * The revision storage wants the base built at (`MachineStore.wantedBases`): the builder that
	 * takes it tells storage the base is no longer wanted for it (`fulfilBase`).
	 */
	wanted?: number;
};

function keyText(key: BaseKey) {
	return `${key.repositoryId}\n${key.os}\n${key.image}`;
}

/**
 * A builder lease for `machineId`, whose registered helper key is `helperPublicKey`, to build
 * `wait`'s base at `commit` from `now`: fresh ids for the lease and the base, so no two builders
 * share a base's prefix.
 */
export function builderLeaseFor(
	machineId: string,
	helperPublicKey: string,
	wait: Pick<BaseWait, "key" | "repository">,
	commit: string,
	now: number,
): BuilderLeaseRecord {
	let { key, repository } = wait;
	return {
		id: randomUUID(),
		machineId,
		baseId: randomUUID(),
		repositoryId: key.repositoryId,
		repositoryOwner: repository.owner,
		repositoryName: repository.name,
		commit,
		os: key.os,
		image: key.image,
		keyId: signingKeyId(publicKeyFromRaw(helperPublicKey)),
		leasedAt: new Date(now),
		expiresAt: new Date(now + BUILDER_LEASE_MS),
	};
}

/**
 * The builder lease its machine's helper is handed, signed by Chopin (`builder-lease`): the helper
 * key it is for, the lease and its base, and what it builds, until the lease ends.
 */
export function signBuilderLease(signer: Signer, lease: BuilderLeaseRecord): SignedEnvelope {
	return signer.sign("builder-lease", lease.expiresAt.getTime(), {
		helperKeyId: lease.keyId,
		leaseId: lease.id,
		baseId: lease.baseId,
		repository: lease.repositoryId,
		os: lease.os,
		environment: lease.image,
	});
}

/** Why a builder's report of its base was refused. */
export class BaseRefused extends Error {
	override name = "BaseRefused";
}

/**
 * The digest `attestation` says `lease`'s builder made its base with, and its kind: a `base` signed
 * object, by the builder machine's own registered helper key (`helperPublicKey`), unexpired at
 * `now`, naming exactly the lease's repository, OS, image and base, and which of the lease's
 * checkpoints it is (`position`): its first, the clean clone before setup (`clone-only`), or its
 * second, after setup (`blueprint`). The helper counts them, never its caller. With them, the guest
 * base its builder's disk came from (`guestBase`, its pool image digest), which a Windows base's
 * always names: a Windows guest runs only on the guest base it was made from. Its signature is
 * checked before any field is read (`verifySigned`). Throws `SignedObjectRefused` or `BaseRefused`
 * otherwise.
 */
export function attestedBase(
	attestation: unknown,
	helperPublicKey: string,
	lease: BuilderLeaseRecord,
	now: number,
): Pick<SnapshotBase, "digest" | "kind" | "guestBase"> {
	let { fields } = verifySigned(attestation, trustedKeys([helperPublicKey]), "base", now);
	let { guestBase, ...named } = fields;
	if (Object.keys(named).toSorted().join() !== ATTESTED.join()) {
		throw new BaseRefused("The base attestation doesn't name exactly what a base's does");
	}
	if (
		fields.repository !== lease.repositoryId || fields.os !== lease.os
		|| fields.environment !== lease.image || fields.baseId !== lease.baseId
	) {
		throw new BaseRefused("The base attestation isn't for what its builder lease builds");
	}
	if (typeof fields.digest !== "string" || !DIGEST.test(fields.digest)) {
		throw new BaseRefused("The base attestation's digest isn't a SHA-256 in lowercase hex");
	}
	if (fields.position !== 1 && fields.position !== 2) {
		throw new BaseRefused("The base attestation's position isn't its lease's first or second");
	}
	if (guestBase !== undefined && (typeof guestBase !== "string" || !DIGEST.test(guestBase))) {
		throw new BaseRefused(
			"The base attestation's guest base isn't a pool image digest in lowercase hex",
		);
	}
	if (guestBase === undefined && lease.os === "windows") {
		throw new BaseRefused(
			"The base attestation of a Windows base doesn't name the guest base its disk came from",
		);
	}
	return {
		digest: fields.digest,
		kind: KINDS[fields.position],
		...(guestBase === undefined ? {} : { guestBase }),
	};
}

/**
 * The base builds Chopin wants, as one process keeps them: those waiting for a builder (oldest
 * first), and those a builder holds, by builder lease. At most one per repository, OS and image
 * waits or builds at a time. A build asked for where a base is current and less than a day old
 * isn't; one that left no base isn't asked for again for `BASE_RETRY_MS`, here or, by storage's
 * clock, after another process saw it end.
 */
export class BaseBuilds {
	#waits = new Map<string, BaseWait>();
	/** The builds builders hold, by builder lease; `spaced` for a build a push asked for. */
	#building = new Map<string, Omit<BaseWait, "at" | "notBefore"> & { spaced?: true }>();
	/** When a build of each key last left no base here, or as storage says one did (`retryLeft`). */
	#failed = new Map<string, number>();
	/** Keys whose build running now started before a change asked for another (`rebuild`). */
	#again = new Set<string>();
	/** When a builder last took a build, by key: a build a push asks for starts 15 minutes after. */
	#started = new Map<string, number>();
	/** The latest revision storage wants each key built at (`rebuild`), for the build that follows one. */
	#wanted = new Map<string, number>();
	/** Revisions of builds that ended until storage stops wanting them (`fulfilled`), by key. */
	#ending = new Map<string, number>();
	/** The revision of each key's last build that ended, recorded or not, here. */
	#done = new Map<string, number>();
	/** How many builds of each key ended here, so a read of its base from before one is read again. */
	#ends = new Map<string, number>();
	/**
	 * The latest revision of each key storage was told is built, from here: a read of storage from
	 * before that, which still wants it, doesn't ask for it again.
	 */
	#told = new Map<string, number>();

	constructor(
		/**
		 * The current base of a key, as storage has it, and whether it is `BASE_REFRESH_MS` old or more
		 * by storage's own clock (`currentBaseDue`).
		 */
		private current: (key: BaseKey) => Promise<{ base: SnapshotBase; due: boolean } | undefined>,
		/**
		 * This process's monotonic clock, in milliseconds: when a build was asked for, when one may
		 * start or be asked again. Storage's clock spaces the builds pushes ask for (`leaseBuilder`).
		 */
		private now: () => number,
		/**
		 * What is left of `BASE_RETRY_MS` after the newest build of a key ended with no base, by
		 * storage's own clock (`baseRetryLeft`), on whichever process saw it end; none where none did.
		 */
		private retryLeft: (key: BaseKey) => Promise<{ leftMs: number } | undefined>,
	) {}

	/**
	 * A Planner of `documentId` (if any) asks for `key`'s base, its repository named `repository`
	 * now: the current one, if one was recorded, and whether one is being built. One is asked for
	 * where none is current or it is a day old, unless one waits, builds, or left no base within
	 * `BASE_RETRY_MS`. The document is told how the build went (`ended`) only where it has no base to
	 * start from meanwhile.
	 */
	async request(
		key: BaseKey,
		repository: RepositoryName,
		documentId?: string,
	): Promise<{ base?: SnapshotBase; building: boolean }> {
		let text = keyText(key);
		let current: { base: SnapshotBase; due: boolean } | undefined;
		let retryLeft: { leftMs: number } | undefined;
		// A build that ends during the read may have recorded a newer base than it read.
		for (let ends = -1; ends !== (this.#ends.get(text) ?? 0);) {
			ends = this.#ends.get(text) ?? 0;
			current = await this.current(key);
			retryLeft = !current || current.due ? await this.retryLeft(key) : undefined;
		}
		let base = current?.base;
		let held = [...this.#building.values()].find(value => keyText(value.key) === text);
		let tell = (documents: Set<string>) => {
			if (!base && documentId !== undefined) documents.add(documentId);
		};
		let answer = (building: boolean) => ({ ...base ? { base } : {}, building });
		if (held) {
			tell(held.documents);
			return answer(true);
		}
		let waiting = this.#waits.get(text);
		if (waiting) {
			waiting.repository = { ...repository };
			tell(waiting.documents);
			return answer(true);
		}
		let now = this.now();
		if (current && !current.due) return answer(false);
		let failed = this.#failed.get(text);
		if (failed !== undefined && now - failed < BASE_RETRY_MS) return answer(false);
		// Another process saw it leave no base: the rest of the hour, by storage's clock.
		if (retryLeft !== undefined) {
			this.leftNoBase(key, retryLeft.leftMs);
			return answer(false);
		}
		let wait: BaseWait = {
			key: { ...key },
			repository: { ...repository },
			at: now,
			documents: new Set(),
		};
		tell(wait.documents);
		this.#waits.set(text, wait);
		return answer(true);
	}

	/**
	 * Something the current base was made from changed, such as a push to `key`'s repository that
	 * changed its blueprint or a lockfile: `key`'s base is built again, however recent, and a build
	 * that left no base is tried again at once. One waiting already builds the latest commit, as its
	 * builder reads the default branch's head as it takes it; a build running now is followed by one
	 * more. A new build starts no sooner than `BASE_PUSH_EVERY_MS` after the last build of `key`
	 * started, here or, `sinceStartMs` ago by storage's clock, on any process. The current base serves
	 * meanwhile. `wanted` is the revision storage wants the base built at (`MachineStore.wantedBases`).
	 * Asked again for a revision it was asked for before (`again`), as after a build whose repository
	 * couldn't be read, it honours that build's hour's wait.
	 */
	rebuild(
		key: BaseKey,
		repository: RepositoryName,
		sinceStartMs?: number,
		wanted?: number,
		again = false,
	) {
		let text = keyText(key);
		// A read of storage from before a later revision.
		if (wanted !== undefined && wanted < this.#newest(text)) return;
		if (sinceStartMs !== undefined) {
			let started = this.now() - sinceStartMs;
			if (started > (this.#started.get(text) ?? -Infinity)) this.#started.set(text, started);
		}
		let failed = this.#failed.get(text);
		if (again && failed !== undefined && this.now() - failed < BASE_RETRY_MS) return;
		this.#failed.delete(text);
		if (wanted !== undefined) this.#wanted.set(text, wanted);
		let waiting = this.#waits.get(text);
		if (waiting) {
			waiting.repository = { ...repository };
			waiting.pushes = (waiting.pushes ?? 0) + 1;
			if (wanted !== undefined) waiting.wanted = wanted;
			return;
		}
		let held = [...this.#building.values()].find(value => keyText(value.key) === text);
		if (held) {
			held.repository = { ...repository };
			this.#again.add(text);
			return;
		}
		this.#waits.set(text, {
			key: { ...key },
			repository: { ...repository },
			at: this.now(),
			documents: new Set(),
			notBefore: this.#nextPush(text),
			pushes: 1,
			...wanted === undefined ? {} : { wanted },
		});
	}

	/**
	 * Whether a wait, a running build, or one that ended carries revision `wanted` of `key`
	 * (`rebuild`), storage was told the base is built at it, or it is older than one of those, as
	 * a read of storage from before a later one is.
	 */
	carries(key: BaseKey, wanted: number): boolean {
		let text = keyText(key);
		return wanted < this.#newest(text) || this.#waits.get(text)?.wanted === wanted
			|| this.#ending.get(text) === wanted
			|| this.#told.get(text) === wanted
			|| [...this.#building.values()].some(held =>
				keyText(held.key) === text && held.wanted === wanted
			);
	}

	/** The newest revision of key `text` storage wanted (`rebuild`) or was told is built, here. */
	#newest(text: string): number {
		return Math.max(this.#wanted.get(text) ?? -Infinity, this.#told.get(text) ?? -Infinity);
	}

	/** When a build a push asks for of key `text` may start: 15 minutes after a builder last took one. */
	#nextPush(text: string): number {
		return Math.max(this.now(), (this.#started.get(text) ?? -Infinity) + BASE_PUSH_EVERY_MS);
	}

	/**
	 * A build of `key` left no base, with `leftMs` of `BASE_RETRY_MS` left after it by storage's clock
	 * (`baseRetryLeft`): it isn't asked for again here meanwhile, as one that ended here isn't.
	 */
	leftNoBase(key: BaseKey, leftMs: number) {
		let text = keyText(key);
		let failed = this.now() - (BASE_RETRY_MS - leftMs);
		if (failed > (this.#failed.get(text) ?? -Infinity)) this.#failed.set(text, failed);
	}

	/** How long `wait` has waited, by this process's clock. */
	waitedMs(wait: BaseWait): number {
		return this.now() - wait.at;
	}

	/** The builds waiting for a builder that may start now, oldest first. */
	waiting(): BaseWait[] {
		let now = this.now();
		return [...this.#waits.values()]
			.filter(wait => (wait.notBefore ?? 0) <= now)
			.toSorted((a, b) => a.at - b.at);
	}

	/**
	 * `wait`'s build can't be built now, as its repository couldn't be read while it had `pushes`
	 * pushes, or its base was too large to check at the head read then: it waits no more, and isn't
	 * asked for again for `BASE_RETRY_MS`, unless a push came since, which keeps it waiting. Returns
	 * the documents that waited on it with no base to start from, where it ended; none where it waits
	 * on.
	 */
	unbuildable(wait: BaseWait, pushes = wait.pushes ?? 0): string[] | undefined {
		let text = keyText(wait.key);
		if (this.#waits.get(text) !== wait) return undefined;
		// A push since its repository was read asks again: it waits on, for the next builder.
		if ((wait.pushes ?? 0) !== pushes) return undefined;
		this.#waits.delete(text);
		this.#failed.set(text, this.now());
		return [...wait.documents];
	}

	/**
	 * A builder took `wait`'s build, under builder lease `lease`, at the default branch's head it read
	 * while the wait had `read.pushes` pushes and carried revision `read.wanted`, none for a build no
	 * push asked for: a push since may be newer than that head, so one more build follows this one.
	 * The build carries `read.wanted` to its end (`carried`), when storage stops wanting the base at it.
	 */
	take(
		wait: BaseWait,
		lease: string,
		read: { pushes: number; wanted: number | undefined } = {
			pushes: wait.pushes ?? 0,
			wanted: wait.wanted,
		},
	) {
		let text = keyText(wait.key);
		let wanted = read.wanted;
		if ((wait.pushes ?? 0) !== read.pushes || wait.wanted !== wanted) this.#again.add(text);
		this.#waits.delete(text);
		// Counted from when it starts, however long it waited for a builder.
		this.#started.set(text, this.now());
		this.#building.set(lease, {
			key: wait.key,
			repository: wait.repository,
			documents: wait.documents,
			...wanted === undefined ? {} : { wanted },
			...wait.notBefore === undefined ? {} : { spaced: true as const },
		});
	}

	/** A builder read back after a restart holds builder `lease`'s build, at the revision it is for. */
	restore(lease: BuilderLeaseRecord) {
		if (this.#building.has(lease.id)) return;
		let text = keyText(lease);
		if (lease.wantedRevision !== undefined && lease.wantedRevision > this.#newest(text)) {
			this.#wanted.set(text, lease.wantedRevision);
		}
		this.#building.set(lease.id, {
			key: { repositoryId: lease.repositoryId, os: lease.os, image: lease.image },
			repository: { owner: lease.repositoryOwner, name: lease.repositoryName },
			documents: new Set(),
			// One for a revision a push asked for is taken as a push's, spaced if it waits again.
			...lease.wantedRevision === undefined
				? {}
				: { wanted: lease.wantedRevision, spaced: true as const },
		});
	}

	/** The revision storage wanted that builder lease `lease`'s build carries (`fulfilBase`), if any. */
	carried(lease: string): number | undefined {
		return this.#building.get(lease)?.wanted;
	}

	/**
	 * Storage was `told` it no longer wants `key`'s base at revision `wanted`, or couldn't be told so,
	 * and then still wants it.
	 */
	fulfilled(key: BaseKey, wanted: number, told: boolean) {
		let text = keyText(key);
		if (this.#ending.get(text) === wanted) this.#ending.delete(text);
		if (told && wanted > (this.#told.get(text) ?? -Infinity)) this.#told.set(text, wanted);
	}

	/** What builder lease `lease` builds, if a builder holds it. */
	building(lease: string): BaseKey | undefined {
		return this.#building.get(lease)?.key;
	}

	/**
	 * Builder lease `lease`'s build ended: with its base recorded (`recorded`), with none, or with
	 * its machine lost. A lost one's build waits for another builder, with whoever waited on it; one
	 * that left no base isn't asked for again for `BASE_RETRY_MS`. Returns the documents that waited
	 * on it with no base to start from.
	 */
	ended(lease: string, how: "recorded" | "none" | "lost"): string[] {
		let held = this.#building.get(lease);
		if (!held) return [];
		this.#building.delete(lease);
		let text = keyText(held.key);
		this.#ends.set(text, (this.#ends.get(text) ?? 0) + 1);
		// Carried on until storage stops wanting the base at it (`fulfilled`), so it isn't asked again.
		if (how !== "lost" && held.wanted !== undefined) {
			this.#ending.set(text, held.wanted);
			this.#done.set(text, held.wanted);
		}
		let again = this.#again.delete(text);
		if (how === "lost") {
			// It waits again, as of the latest revision storage wants, as it reads the head afresh, unless
			// a build here already ended at that one.
			let latest = this.#wanted.get(text);
			let wanted = latest !== undefined && (held.wanted === undefined || latest > held.wanted)
					&& latest !== this.#done.get(text)
				? latest
				: held.wanted;
			if (!this.#waits.has(text)) {
				let { wanted: _carried, spaced, ...rest } = held;
				this.#waits.set(text, {
					...rest,
					at: this.now(),
					// A push's build is still one: spaced from the lost one's start, here and by storage.
					...spaced ? { notBefore: this.#nextPush(text) } : {},
					...wanted === undefined ? {} : { wanted },
				});
			}
			return [];
		}
		if (how === "none" && !again) this.#failed.set(text, this.now());
		else this.#failed.delete(text);
		// It began before a change it couldn't have built: one more build follows, with no document
		// waiting on it, as the base it recorded, if any, serves meanwhile.
		if (again && !this.#waits.has(text)) {
			let wanted = this.#wanted.get(text);
			this.#waits.set(text, {
				key: held.key,
				repository: held.repository,
				at: this.now(),
				documents: new Set(),
				notBefore: this.#nextPush(text),
				pushes: 1,
				...wanted === undefined ? {} : { wanted },
			});
		}
		return [...held.documents];
	}
}
