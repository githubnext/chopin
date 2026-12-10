import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readOwn, writeOwn } from "./ai-agent";
import { FAST_FORWARD_FOLDER } from "./launch-spec";
import { askImageHelper, imageTooLarge, plainCode } from "./pool-image-helper";
import {
	coreDumpsOff,
	engineReadsKeyFiles,
	grantSnapshotSecrets,
	HOST_FACTS,
	type HostSnapshotPaths,
	type PathFacts,
	privateMemoryFolder,
	runHostSnapshots,
	swapOff,
} from "./snapshot-engine";
import type { SnapshotGrant, SnapshotKey } from "./snapshot-grant";
import { snapshotObject } from "./snapshot-json";
import type {
	SnapshotSaveRequest,
	SnapshotServiceResult,
	SnapshotWakeReport,
} from "./snapshot-service";
import { shownText } from "./terminal-text";

const COMMAND_CLEANUP_MS = 75_000;
const REFUSAL_FIX =
	"Its files were left on this machine. Check the pool image helper and the machine log.";
const REFUSAL = `Couldn't verify the Planner's image. ${REFUSAL_FIX}`;
const STORE_ERRORS = new Set([
	"no-storage",
	"bad-storage-url",
	"credentials-missing",
	"credentials-invalid",
	"credentials-expired",
	"access-denied",
	"unreachable",
	"throttled",
]);

type Alias = {
	begin(signal: AbortSignal): Promise<{ fromGeneration: number; generation: number } | undefined>;
	finish(generation: number, signal: AbortSignal): Promise<void>;
	/** Tells Chopin saved point `from`, the one the wake named, is published as `generation`. */
	restored(generation: number, from: number, signal: AbortSignal): Promise<void>;
};
type Ledger = {
	document: string;
	chain: string;
	base: string;
	attached: number;
	generation: number;
	rollbackHead?: number;
	turn?: string;
};

/** A key as the text forms a file could hold it in: hex, base64url and base64, padded or not. */
function keyTexts(key: Uint8Array) {
	let bytes = Buffer.from(key);
	let base64 = bytes.toString("base64");
	return [bytes.toString("hex"), bytes.toString("base64url"), base64, base64.replace(/=+$/, "")];
}

function sameKey(a: SnapshotKey, b: SnapshotKey) {
	return a.version === b.version && a.key.length === b.key.length && timingSafeEqual(a.key, b.key);
}

function sameEncryption(a: SnapshotGrant["encryption"], b: SnapshotGrant["encryption"]) {
	if (!a && !b) return true;
	if (!a || !b) return false;
	return sameKey(a.disk, b.disk) && sameKey(a.base, b.base);
}

export class PlannerSnapshotBlocked extends Error {
	constructor(
		readonly reason: "store-unavailable" | "timed-out" | "snapshot-refused" | "snapshot-conflict",
		message: string,
	) {
		super(message);
	}
}

function optionalGeneration(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function readLedger(path: string): Ledger | undefined {
	let raw = readOwn(path);
	if (raw === undefined) return undefined;
	let value = snapshotObject(JSON.parse(raw));
	if (
		!value || typeof value.document !== "string" || typeof value.chain !== "string"
		|| typeof value.base !== "string" || !optionalGeneration(value.attached)
		|| !optionalGeneration(value.generation) || value.generation < value.attached
		|| (value.rollbackHead !== undefined
			&& (!optionalGeneration(value.rollbackHead) || value.rollbackHead >= value.generation))
	) throw new PlannerSnapshotBlocked("snapshot-refused", REFUSAL);
	return {
		document: value.document,
		chain: value.chain,
		base: value.base,
		attached: value.attached,
		generation: value.generation,
		...(typeof value.rollbackHead === "number" ? { rollbackHead: value.rollbackHead } : {}),
		...(typeof value.turn === "string" ? { turn: value.turn } : {}),
	};
}

function commandError(value: unknown) {
	return snapshotObject(snapshotObject(value)?.error);
}

function problem(value: unknown) {
	let code = commandError(value)?.code;
	// The engine's word for the helper's `image-too-large`: a wake that stays refused however often
	// it is asked, as the helper's own refusal does.
	if (code === "image-over-limit") return imageTooLarge(commandError(value)?.message, code);
	if (typeof code === "string" && STORE_ERRORS.has(code)) {
		return new PlannerSnapshotBlocked(
			"store-unavailable",
			"Couldn't reach the snapshot store. Check its credentials and connection.",
		);
	}
	return new PlannerSnapshotBlocked(
		"snapshot-refused",
		`Couldn't verify the Planner's image (${plainCode(code)}). ${REFUSAL_FIX}`,
	);
}

/** The shortest value the host engine scans for: it refuses a save asked to scan a shorter one. */
const SCANNED_BYTES = 8;

/**
 * The file at `path` as itself, not by its name: its device, inode and the time its inode last
 * changed, which a file put there later doesn't share. None when nothing plain is there.
 */
function fileIdentity(path: string) {
	let found = lstatSync(path, { throwIfNoEntry: false, bigint: true });
	return found?.isFile() ? `${found.dev}:${found.ino}:${found.ctimeNs}` : undefined;
}

export class PlannerImage {
	readonly cwd: string;
	readonly slot: string;
	readonly image: string;
	readonly exportWork: string;
	readonly #ledgerPath: string;
	#ledger?: Ledger;
	#wake?: SnapshotWakeReport;

	constructor(
		readonly paths: HostSnapshotPaths,
		readonly document: string,
		private readonly facts: PathFacts = HOST_FACTS,
		private readonly log?: (line: string) => void,
	) {
		this.slot = `planner-${createHash("sha256").update(document).digest("hex").slice(0, 48)}`;
		this.cwd = join(paths.staging, this.slot);
		this.image = join(paths.images, `${this.slot}.img`);
		this.exportWork = join(paths.exportsDirectory, `${this.slot}.work`);
		this.#ledgerPath = join(this.cwd, "mounted.json");
	}

	#open() {
		mkdirSync(this.cwd, { mode: 0o700 });
	}

	#prepare() {
		try {
			this.#open();
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		let dir = lstatSync(this.cwd);
		if (
			!dir.isDirectory() || dir.uid !== process.getuid!() || (dir.mode & 0o077)
			|| realpathSync(this.cwd) !== this.cwd
		) {
			throw new PlannerSnapshotBlocked(
				"snapshot-refused",
				"The pool snapshot staging folder isn't private. Check the pool image.",
			);
		}
	}

	#options(grant: SnapshotGrant) {
		return {
			storeUrl: grant.url,
			credentialFile: join(this.cwd, "store.json"),
			baseStoreUrl: grant.base.url,
			baseCredentialFile: join(this.cwd, "base-store.json"),
			imageDir: this.paths.images,
			baseCacheDir: this.paths.baseCache,
			mountHelper: this.paths.helper,
			helperImageDir: this.paths.images,
			helperSlotDir: this.paths.slotsDirectory,
			chain: grant.chain,
		};
	}

	/**
	 * Runs `use` with the arguments that hand the engine Chopin's keys: none where the saved files
	 * aren't sealed; else the base's key (`--base-encryption-key-file`) and, unless `baseOnly`, the
	 * document's (`--encryption-key-file`), each a file of its own, 0600 in a fresh 0700 folder of the
	 * machine's private folder in memory (`paths.keys`), removed once `use` ends, whatever it came to.
	 * Never in an argument's text or an environment, and never on a disk. Without that folder, or with
	 * an engine that can't read both key files, the files are refused, never used without the keys.
	 */
	async #withKeys<T>(
		grant: SnapshotGrant,
		baseOnly: boolean,
		use: (keys: string[]) => Promise<T>,
	): Promise<T> {
		if (!grant.encryption) return await use([]);
		// A core dump a collector keeps could hold a key, whatever this process's limit says.
		if (!coreDumpsOff(this.facts)) {
			throw new PlannerSnapshotBlocked(
				"snapshot-refused",
				"This pool machine could keep a core dump that holds Chopin's encryption keys: its kernel sends core dumps to a program, such as apport or systemd-coredump, or its connector's core file limit isn't 0, soft and hard. It can't restore or save this Planner's files. Set kernel.core_pattern to a file in the pool image, and run the connector as its service.",
			);
		}
		// With swap on, a key in a file in memory or in a process could be written to a disk.
		if (!swapOff(this.facts)) {
			throw new PlannerSnapshotBlocked(
				"snapshot-refused",
				"This pool machine has swap on, so Chopin's encryption keys could reach its disk, and it can't restore or save this Planner's files. Turn swap off in the pool image.",
			);
		}
		let keys = this.paths.keys;
		if (!keys || !privateMemoryFolder(keys, this.facts)) {
			throw new PlannerSnapshotBlocked(
				"snapshot-refused",
				"This pool machine has no private folder in memory to hand Chopin's encryption keys to its snapshot engine in, so it can't restore or save this Planner's files. Run its connector as its user's systemd service, whose runtime folder ($XDG_RUNTIME_DIR) is in memory.",
			);
		}
		if (!await engineReadsKeyFiles(this.paths.engine)) {
			throw new PlannerSnapshotBlocked(
				"snapshot-refused",
				"This pool machine's snapshot engine can't read Chopin's encryption keys, so it can't restore or save this Planner's files. Update the pool image.",
			);
		}
		let folder = mkdtempSync(join(keys, "key-"));
		try {
			let file = (name: string, key: SnapshotKey) => {
				let path = join(folder, name);
				writeFileSync(path, key.key, { mode: 0o600, flag: "wx" });
				return path;
			};
			return await use([
				...baseOnly ? [] : ["--encryption-key-file", file("disk.key", grant.encryption.disk)],
				"--base-encryption-key-file",
				file("base.key", grant.encryption.base),
			]);
		} finally {
			rmSync(folder, { recursive: true, force: true });
		}
	}

	#credentials(grant: SnapshotGrant) {
		let env = this.#options(grant);
		writeOwn(env.credentialFile, JSON.stringify(grant.credential));
		writeOwn(env.baseCredentialFile, JSON.stringify(grant.base.credential));
		return env;
	}

	/**
	 * The folder beside the restored repository its fast-forward makes and removes (`FAST_FORWARD`):
	 * a random name, kept in this image's private folder while the image is held, so no folder the
	 * person or the guest made has it and a guest stopped part way leaves only that one behind. Made
	 * when a launch is to `move`; else the one an earlier launch was given, which every later launch
	 * from this image removes, if there is one.
	 */
	fastForwardFolder(move: boolean) {
		let path = join(this.cwd, "fast-forward");
		let kept = readOwn(path);
		if (kept && FAST_FORWARD_FOLDER.test(kept)) return kept;
		if (!move) return undefined;
		let folder = `.chopin-fast-forward.${randomBytes(12).toString("base64url")}`;
		writeOwn(path, folder);
		return folder;
	}

	#kept(ledger: Ledger) {
		writeOwn(this.#ledgerPath, JSON.stringify(ledger));
		this.#ledger = ledger;
	}

	get #worktree() {
		return join(this.paths.slotsDirectory, `${this.slot}.root`);
	}

	/**
	 * Where this connector notes that it detached this slot's image and removed it itself: outside
	 * the slot's own folder, which goes with it, in the connector's private staging folder.
	 */
	get #detachedPath() {
		return join(this.paths.staging, `${this.slot}.detached`);
	}

	/**
	 * Whether this slot holds nothing a set-up could lose: this connector detached its image for this
	 * document, giving up what it held, and no image is there now. An image a detach stopped part way
	 * left, after its note, is the one it gave up only if it is that very file (`fileIdentity`), and
	 * then goes first; any other is kept, and the slot isn't forced. The host CLI refuses to set up a
	 * slot it set up before unless told to (`--force`), as it can't know whether its files were saved.
	 */
	#detachedHere() {
		let note = readOwn(this.#detachedPath);
		let detached: Record<string, unknown> | undefined;
		try {
			detached = note === undefined ? undefined : snapshotObject(JSON.parse(note));
		} catch {
			return false;
		}
		if (detached?.document !== this.document) return false;
		if (!lstatSync(this.image, { throwIfNoEntry: false })) return true;
		let given = detached.image;
		if (typeof given !== "string" || !given || fileIdentity(this.image) !== given) return false;
		rmSync(this.image, { force: true });
		return !lstatSync(this.image, { throwIfNoEntry: false });
	}

	async #status(signal: AbortSignal) {
		let state = await askImageHelper(
			this.paths.helper,
			{ op: "status", imageId: this.slot },
			signal,
		);
		if (typeof state.attached !== "boolean") {
			throw new PlannerSnapshotBlocked("snapshot-refused", REFUSAL);
		}
		return state;
	}

	#match(grant: SnapshotGrant, state: Record<string, unknown>, ledger: Ledger | undefined) {
		if (
			!ledger || ledger.document !== this.document || ledger.chain !== grant.chain
			|| ledger.base !== grant.base.id || grant.generation > ledger.generation
			|| grant.generation < ledger.attached || state.slot !== this.slot
			|| state.document !== this.document || state.chain !== grant.chain
			|| state.generation !== ledger.attached || state.root !== true || state.work !== true
			|| state.home !== true
		) {
			throw new PlannerSnapshotBlocked(
				"snapshot-conflict",
				`Couldn't reconcile the held image for document ${this.document}, chain ${grant.chain}: Chopin recorded generation ${grant.generation}, this machine confirmed ${
					ledger?.generation ?? "none"
				}. The image stays attached.`,
			);
		}
		this.#ledger = ledger;
	}

	async wake(
		grant: SnapshotGrant,
		signal: AbortSignal,
		alias: Alias,
		refresh?: () => Promise<SnapshotGrant>,
	): Promise<SnapshotWakeReport> {
		this.#prepare();
		let state = await this.#status(signal);
		let prior = readLedger(this.#ledgerPath);
		if (
			state.attached && state.document === this.document && typeof state.chain === "string"
			&& state.chain !== grant.chain
		) {
			await this.detach();
			return this.wake(grant, signal, alias, refresh);
		}
		if (state.attached) {
			this.#match(grant, state, prior);
			let ledger = this.#ledger!;
			if (grant.rollback) {
				// A restore this image published, which Chopin hasn't heard of yet: told again before
				// anything starts, as a stop or a refusal may have come between the publish and its report.
				if (
					ledger.attached === grant.generation && ledger.rollbackHead === grant.rollback.head
					&& ledger.generation > grant.rollback.head
				) {
					await alias.restored(ledger.generation, grant.generation, signal);
					this.#kept({
						document: ledger.document,
						chain: ledger.chain,
						base: ledger.base,
						attached: ledger.attached,
						generation: ledger.generation,
						...(grant.turn ? { turn: grant.turn } : {}),
					});
					return this.#wake ??= {
						restored: "generation",
						generation: ledger.generation,
						...(grant.turn ? { turn: grant.turn } : {}),
					};
				}
				throw new PlannerSnapshotBlocked(
					"snapshot-conflict",
					`Couldn't reconcile the held image for document ${this.document}, chain ${grant.chain}: Chopin asked to restore saved point ${grant.generation} over head ${grant.rollback.head}, this machine confirmed ${ledger.generation}. The image stays attached.`,
				);
			}
			if (ledger.rollbackHead !== undefined) {
				if (grant.generation !== ledger.generation) {
					throw new PlannerSnapshotBlocked(
						"snapshot-conflict",
						`Couldn't reconcile the held image for document ${this.document}, chain ${grant.chain}: Chopin recorded generation ${grant.generation}, this machine holds an unconfirmed restore at ${ledger.generation}. The image stays attached.`,
					);
				}
				this.#kept({
					document: ledger.document,
					chain: ledger.chain,
					base: ledger.base,
					attached: ledger.attached,
					generation: ledger.generation,
					...(grant.turn ? { turn: grant.turn } : {}),
				});
			}
			return this.#wake ??= grant.generation === 0 ? { restored: "base" } : {
				restored: "generation",
				generation: grant.generation,
				...(grant.turn ? { turn: grant.turn } : {}),
			};
		}
		// Each command gets the keys of what it reads or writes, when they are sealed: a fetch reads only
		// the base.
		let run = (args: string[], useSignal = signal) =>
			this.#withKeys(grant, args[1] === "fetch", key =>
				runHostSnapshots({
					engine: this.paths.engine,
					cwd: this.cwd,
					args: [...args, ...key, "--json"],
					signal: useSignal,
					env,
					secrets: grantSnapshotSecrets(grant),
				}));
		let logFailure = (verb: string, answer: Awaited<ReturnType<typeof runHostSnapshots>>) => {
			if (!answer.stderr) return;
			let code = plainCode(commandError(answer.value)?.code);
			this.log?.(
				`Snapshot ${verb} failed for ${shownText(this.document)} (${code}): ${answer.stderr}`,
			);
		};
		let env = this.#credentials(grant);
		let baseRecord = join(this.cwd, "base-record.json");
		let record = join(this.cwd, "record.json");
		let baseImage = join(this.paths.images, `${grant.base.id}.img`);
		let sameBase = [
			"--expect-base",
			grant.base.contentId,
			"--expect-raw-sha256",
			grant.base.rawSha256,
			"--expect-compact-sha256",
			grant.base.compactSha256,
		];
		let confirmed = (answer: Awaited<ReturnType<typeof runHostSnapshots>>) =>
			answer.code === 0 && snapshotObject(answer.value);
		try {
			let fetched = await run([
				"host",
				"fetch",
				grant.base.contentId,
				"--expect-raw-sha256",
				grant.base.rawSha256,
				"--expect-compact-sha256",
				grant.base.compactSha256,
				"--output",
				baseImage,
			]);
			if (!confirmed(fetched)) {
				logFailure("fetch", fetched);
				throw problem(fetched.value);
			}
			if (refresh) {
				let next = await refresh();
				if (
					next.chain !== grant.chain || next.generation !== grant.generation
					|| next.rollback?.head !== grant.rollback?.head
					|| !sameEncryption(next.encryption, grant.encryption)
					|| next.base.id !== grant.base.id
					|| next.base.contentId !== grant.base.contentId
					|| next.base.rawSha256 !== grant.base.rawSha256
					|| next.base.compactSha256 !== grant.base.compactSha256
				) throw new PlannerSnapshotBlocked("snapshot-conflict", REFUSAL);
				grant = next;
				env = this.#credentials(grant);
			}
			writeOwn(baseRecord, JSON.stringify(grant.base.record));
			writeOwn(record, JSON.stringify(grant.record));
			await askImageHelper(
				this.paths.helper,
				{ op: "adopt-base", baseId: grant.base.id, record: grant.base.record },
				signal,
				grant.recordExpiresAt,
			);
			let selection = [
				"--image",
				this.image,
				"--expect",
				record,
				"--expect-generation",
				String(grant.generation),
				...sameBase,
			];
			let force = this.#detachedHere() ? ["--force"] : [];
			// A saved point a person asked to restore is restored, then published after Chopin's newest.
			let rollback = grant.rollback;
			let start = grant.generation === 0
				? ["host", "init", "--base", grant.base.contentId, "--worktree", this.#worktree, ...force]
				: [
					"host",
					rollback ? "rollback" : "restore",
					"--into",
					this.#worktree,
					"--generation",
					String(grant.generation),
					...force,
				];
			let head = rollback?.head ?? grant.generation;
			let mounted = await run([...start, ...selection, "--head-must-be", String(head)]);
			let failure = commandError(mounted.value);
			let recorded = grant.generation;
			let skipped: number | undefined;
			let aheadAt = grant.generation > 0 && mounted.code !== 0 && failure?.code === "chain-conflict"
					&& failure.conflict === "head-advanced" && typeof failure.headGeneration === "number"
				? failure.headGeneration
				: undefined;
			let advanced = aheadAt === head + 1;
			if (rollback && aheadAt === head + 2) {
				// Two past Chopin's head, with this restore asked for: only a restore of it that an earlier
				// machine published over a save Chopin never accepted, and stopped before telling Chopin.
				// Chopin checks the store's head holds exactly this saved point before it records it, so it
				// is settled as it stands and never published again; the image is then set up from it.
				await alias.restored(aheadAt, grant.generation, signal);
				let next = refresh ? await refresh() : undefined;
				if (
					!next || next.rollback || next.chain !== grant.chain || next.generation !== aheadAt
					|| !sameEncryption(next.encryption, grant.encryption)
				) {
					throw new PlannerSnapshotBlocked(
						"snapshot-conflict",
						`Chopin recorded the restore of saved point ${grant.generation} that an earlier machine published as generation ${aheadAt}. Wake the Planner again to start from it.`,
					);
				}
				return await this.wake(next, signal, alias, refresh);
			}
			if (rollback) {
				// Over one save Chopin never accepted, it is published after that one.
				if (advanced) {
					mounted = await run([...start, ...selection, "--head-must-be", String(head + 1)]);
				}
				let answer = snapshotObject(mounted.value);
				let published = answer?.generation;
				if (
					!confirmed(mounted) || answer?.chain !== grant.chain || typeof published !== "number"
					|| published !== head + (advanced ? 2 : 1)
				) {
					logFailure("rollback", mounted);
					throw problem(mounted.value);
				}
				// What the image holds is kept as soon as the engine published it, before the helper is asked
				// whether it holds it: a stop, a refusal or a lost answer in between leaves a held image the
				// next wake knows, which tells Chopin only once the helper says it holds it.
				let held: Ledger = {
					document: this.document,
					chain: grant.chain,
					base: grant.base.id,
					attached: grant.generation,
					generation: published,
					rollbackHead: rollback.head,
					...(grant.turn ? { turn: grant.turn } : {}),
				};
				this.#kept(held);
				this.#match(grant, await this.#status(signal), held);
				rmSync(this.#detachedPath, { force: true });
				await alias.restored(published, grant.generation, signal);
				recorded = published;
			} else if (advanced) {
				let begin = await alias.begin(signal);
				if (
					!begin || begin.fromGeneration !== grant.generation
					|| begin.generation !== grant.generation + 2
				) throw new PlannerSnapshotBlocked("snapshot-conflict", REFUSAL);
				mounted = await run([
					...start,
					...selection,
					"--head-must-be",
					String(grant.generation + 1),
					"--skip-unacknowledged",
				]);
				let answer = snapshotObject(mounted.value);
				if (
					mounted.code === 0 && answer?.generation === begin.generation
					&& answer.skippedUnacknowledged === grant.generation + 1
				) {
					await alias.finish(begin.generation, signal);
					recorded = begin.generation;
					skipped = grant.generation + 1;
				} else {
					logFailure("restore", mounted);
					throw problem(mounted.value);
				}
			}
			let answer = snapshotObject(mounted.value);
			if (
				!confirmed(mounted) || answer?.chain !== grant.chain
				|| (grant.generation > 0 && answer.generation !== recorded)
			) {
				logFailure(grant.generation === 0 ? "init" : rollback ? "rollback" : "restore", mounted);
				throw problem(mounted.value);
			}
			let ledger = {
				document: this.document,
				chain: grant.chain,
				base: grant.base.id,
				attached: grant.generation,
				generation: recorded,
				...(grant.turn ? { turn: grant.turn } : {}),
			};
			this.#match(grant, await this.#status(signal), ledger);
			this.#kept(ledger);
			rmSync(this.#detachedPath, { force: true });
			return this.#wake = grant.generation === 0 ? { restored: "base" } : {
				restored: "generation",
				generation: recorded,
				...(grant.turn ? { turn: grant.turn } : {}),
				...(skipped === undefined ? {} : { skippedUnacknowledged: { generation: skipped } }),
			};
		} finally {
			for (let file of [env.credentialFile, env.baseCredentialFile, baseRecord, record]) {
				rmSync(file, { force: true });
			}
		}
	}

	async save(
		grant: SnapshotGrant,
		input: SnapshotSaveRequest,
		captured: () => void,
		values: readonly string[],
		signal: AbortSignal,
	): Promise<SnapshotServiceResult> {
		let ledger = this.#ledger;
		if (!ledger || ledger.chain !== grant.chain || ledger.base !== grant.base.id) {
			return { saved: false, reason: "snapshot-conflict" };
		}
		// A credential shorter than the engine can scan for can't be kept out of the files: no save.
		if (values.some(value => value && Buffer.byteLength(value) < SCANNED_BYTES)) {
			return { saved: false, reason: "save-failed" };
		}
		let env = this.#credentials(grant);
		let secrets = join(this.cwd, "scan.json");
		try {
			let sealed = grant.encryption;
			writeOwn(
				secrets,
				JSON.stringify({
					values: [
						...new Set(
							[
								...values,
								grant.credential.sas,
								grant.base.credential.sas,
								// The keys, as text a file could hold them in, are never saved either.
								...sealed ? [sealed.disk, sealed.base].flatMap(({ key }) => keyTexts(key)) : [],
							].filter(Boolean),
						),
					],
				}),
			);
			let response = await this.#withKeys(grant, false, keyArgs =>
				runHostSnapshots({
					engine: this.paths.engine,
					cwd: this.cwd,
					signal,
					captured,
					env,
					args: [
						"host",
						"save",
						"--worktree",
						this.#worktree,
						"--image",
						this.image,
						"--base",
						grant.base.contentId,
						"--helper-base-id",
						grant.base.id,
						"--head-must-be",
						String(ledger.generation),
						"--turn",
						input.turn,
						"--scan-secrets-file",
						secrets,
						...keyArgs,
						"--json",
						"--json-events",
					],
				})).catch((error: unknown) => {
					if (error instanceof PlannerSnapshotBlocked) return undefined;
					throw error;
				});
			// The keys couldn't be handed to the engine here, as its wake could: said, so the notice says why.
			if (!response) return { saved: false, reason: "keys-unreadable" };
			let report = snapshotObject(response.value);
			let failure = commandError(report);
			if (response.code !== 0 || report?.saved !== true) {
				let code = failure?.code;
				let reason = code === "secret-in-diff"
					? "credential-in-image"
					: typeof code === "string" && STORE_ERRORS.has(code)
					? "store-unavailable"
					: code === "chain-conflict"
					? failure?.conflict === "head-missing" ? "head-missing" : "head-advanced"
					// Over the helper's limit, or a full disk on its machine.
					: code === "image-too-large" || code === "image-over-limit"
					? "image-too-large"
					: code === "checkpoint-timeout" || code === "busy" || code === "not-mounted"
					? "checkpoint-failed"
					: "save-failed";
				return { saved: false, reason };
			}
			// The head was this image's generation (`--head-must-be`): a save publishes the next one.
			if (report.unchanged === true) return { saved: false, reason: "save-unchanged" };
			let { generation, snapshotId, attestation } = report;
			if (
				generation !== ledger.generation + 1 || typeof snapshotId !== "string"
				|| !/^[A-Za-z0-9_-]{1,256}$/.test(snapshotId) || !snapshotObject(attestation)
			) {
				return { saved: false, reason: "save-failed" };
			}
			this.#kept({
				document: ledger.document,
				chain: ledger.chain,
				base: ledger.base,
				attached: ledger.attached,
				generation,
				turn: input.turn,
			});
			return { saved: true, generation, snapshot: snapshotId, attestation };
		} finally {
			for (let file of [env.credentialFile, env.baseCredentialFile, secrets]) {
				rmSync(file, { force: true });
			}
		}
	}

	async detach() {
		let signal = AbortSignal.timeout(COMMAND_CLEANUP_MS);
		let state = await this.#status(signal);
		if (state.attached) {
			await askImageHelper(this.paths.helper, { op: "detach", imageId: this.slot }, signal);
		}
		// Noted once the helper let the image go and before anything is removed, with the very file
		// given up, so a detach stopped part way still lets the next set-up of the slot finish it, and
		// only it (`#detachedHere`).
		writeOwn(
			this.#detachedPath,
			JSON.stringify({ document: this.document, image: fileIdentity(this.image) ?? null }),
		);
		rmSync(this.image, { force: true });
		rmSync(this.cwd, { recursive: true, force: true });
		this.#ledger = undefined;
		this.#wake = undefined;
	}
}
