/**
 * Moves stored credentials off the forms an operator is retiring (`bun run credentials retire`) to
 * the form new ones are sealed under now, as the writer, a page at a time. The store that keeps each
 * value opens it for its record, seals it afresh for the same record, and writes it only while
 * storage still holds the very bytes it opened (`CredentialFormStore.move`): a write that landed
 * meanwhile stands, and the next pass reads it again. With no retirement under way, a pass does
 * nothing. The census (`bun run credentials census`) says when a form can be retired; each pass
 * logs what it moved, and what it couldn't.
 */

import { coveredBy } from "../storage/credential-forms";
import { CredentialKeyUnavailable } from "./sealing";

import type { CredentialForm, SealedColumn, SealedValue, StorageAdapter } from "../storage/port";

/** How many stored values of a column a pass reads at a time. */
const PAGE = 200;

/** Every column that holds a sealed credential, in the order a pass reads them. */
const COLUMNS: readonly SealedColumn[] = [
	"web_sessions.credential_ciphertext",
	"web_sessions.held_ciphertext",
	"revocations_owed.ciphertext",
	"repository_logins.ciphertext",
	"ai_credentials.ciphertext",
	"ai_credentials.tokens",
	"machines.credential_ciphertext",
	"machine_databases.ciphertext",
	"machine_databases.candidate_ciphertext",
];

/**
 * What moving one stored value came to: `moved`; `lost` where a write landed first; `gone` where
 * storage keeps no such record; `unopenable` where this deployment can't open it.
 */
export type MoveOutcome = "moved" | "lost" | "gone" | "unopenable";

/**
 * The store that moves each column's values (`Sessions.moveStored`, ...), where one does: given the
 * value as the job read it, and the forms being retired.
 */
export type Movers = {
	[Column in SealedColumn]?: (
		value: SealedValue & { column: Column },
		retiring: readonly CredentialForm[],
	) => Promise<MoveOutcome>;
};

/** What one pass found and did. */
export type MovePass = {
	/** The forms being retired as the pass began; with none, it did nothing. */
	retiring: CredentialForm[];
	/** The form it moved values to. */
	target?: CredentialForm;
	/**
	 * What came of each value it read, by column: `unmovable` for a column no store here moves
	 * (`CredentialMoves`'s `movers`).
	 */
	columns: Partial<Record<SealedColumn, Partial<Record<MoveOutcome | "unmovable", number>>>>;
	/**
	 * Why it stopped before reading every value under those forms: this process stopped being the
	 * writer, Key Vault didn't answer, or the form new values are sealed under is itself retiring.
	 */
	stopped?: "writer" | "key-vault" | "target-retiring";
};

export class CredentialMoves {
	readonly #storage: StorageAdapter;
	readonly #movers: Movers;
	readonly #target: () => Promise<CredentialForm>;
	readonly #writer: () => boolean;
	readonly #log: (line: string) => void;

	constructor(options: {
		storage: StorageAdapter;
		/** The store that moves each column's values; a column without one is counted, never moved. */
		movers: Movers;
		/** The form new values are sealed under now. Throws `CredentialKeyUnavailable` as sealing does. */
		target: () => Promise<CredentialForm>;
		/** Whether this process is the writer now, and not stopping. */
		writer: () => boolean;
		log?: (line: string) => void;
	}) {
		this.#storage = options.storage;
		this.#movers = options.movers;
		this.#target = options.target;
		this.#writer = options.writer;
		this.#log = options.log ?? (line => console.info(line));
	}

	/**
	 * One pass over every stored value sealed under a form being retired, each moved to the form new
	 * values are sealed under now where a store here moves its column. Stops, having moved what it
	 * moved, once this process isn't the writer, or Key Vault doesn't answer.
	 */
	async pass(): Promise<MovePass> {
		let retiring = await this.#storage.credentialForms.retiring();
		let pass: MovePass = { retiring, columns: {} };
		if (retiring.length === 0) return pass;
		if (!this.#writer()) return this.#told({ ...pass, stopped: "writer" });
		try {
			pass.target = await this.#target();
		} catch (err) {
			if (err instanceof CredentialKeyUnavailable) {
				return this.#told({ ...pass, stopped: "key-vault" });
			}
			throw err;
		}
		let target = pass.target;
		if (retiring.some(form => coveredBy(target, form))) {
			return this.#told({ ...pass, stopped: "target-retiring" });
		}
		for (let column of COLUMNS) {
			// Each value it is given is of `column`.
			let mover = this.#movers[column] as
				| ((value: SealedValue, retiring: readonly CredentialForm[]) => Promise<MoveOutcome>)
				| undefined;
			let counts: Partial<Record<MoveOutcome | "unmovable", number>> = {};
			let after: string | undefined;
			for (;;) {
				let page = await this.#storage.credentialForms.unmoved(column, retiring, after, PAGE);
				for (let value of page) {
					if (!this.#writer()) return this.#told({ ...pass, stopped: "writer" });
					let outcome: MoveOutcome | "unmovable" = "unmovable";
					if (mover) {
						try {
							outcome = await mover(value, retiring);
						} catch (err) {
							if (!(err instanceof CredentialKeyUnavailable)) throw err;
							return this.#told({ ...pass, stopped: "key-vault" });
						}
					}
					counts[outcome] = (counts[outcome] ?? 0) + 1;
					pass.columns[column] = counts;
				}
				if (page.length < PAGE) break;
				after = page.at(-1)!.key;
			}
		}
		return this.#told(pass);
	}

	/** `pass`, logged for the operator. */
	#told(pass: MovePass): MovePass {
		let total = (outcome: MoveOutcome | "unmovable") =>
			Object.values(pass.columns).reduce((sum, counts) => sum + (counts[outcome] ?? 0), 0);
		let left = (["lost", "gone", "unopenable", "unmovable"] as const)
			.map(outcome => ({ outcome, count: total(outcome) }))
			.filter(({ count }) => count > 0)
			.map(({ outcome, count }) => `${count} ${LEFT[outcome]}`);
		this.#log(
			`[credentials] moved ${total("moved")} stored credentials off ${pass.retiring.join(", ")}${
				pass.target ? ` to ${pass.target}` : ""
			}${left.length ? `; left ${left.join(", ")}` : ""}${
				pass.stopped ? `; stopped: ${STOPPED[pass.stopped]}` : ""
			}.`,
		);
		return pass;
	}
}

/** What each kind of value a pass left under a retiring form is, for the log. */
const LEFT: Record<"lost" | "gone" | "unopenable" | "unmovable", string> = {
	lost: "written meanwhile, for the next pass",
	gone: "whose login has expired or ended, for the clean-up to delete",
	unopenable: "this deployment can't open",
	unmovable: "in columns nothing here moves",
};

/** Why a pass stopped, for the log. */
const STOPPED: Record<NonNullable<MovePass["stopped"]>, string> = {
	writer: "this process is no longer the writer; the next writer's pass goes on",
	"key-vault": "Key Vault didn't answer; the next pass tries again",
	"target-retiring":
		"new credentials are sealed under a form being retired, so there is nowhere to move them; set CREDENTIAL_SEAL, or the key version, to a form that isn't being retired",
};
