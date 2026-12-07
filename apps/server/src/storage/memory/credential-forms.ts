import { coveredBy, credentialForm } from "../credential-forms";
import { conflict, CredentialFormFenced } from "../errors";

import type { Lease } from "../model";
import type {
	CensusCount,
	CredentialCensus,
	CredentialForm,
	CredentialFormStore,
	CustodyIntent,
	CustodyRecord,
	MovableColumn,
	SealedColumn,
	SealedValue,
} from "../port";

/** How many row keys a census names for each column, as PostgreSQL's does. */
const NAMED_ROWS = 20;

/** How many of `values` are sealed under each form, the most used first. */
function inUse(values: readonly SealedValue[]): { form: CredentialForm; count: number }[] {
	let counts = new Map<CredentialForm, number>();
	for (let value of values) {
		let form = credentialForm(value.bytes);
		counts.set(form, (counts.get(form) ?? 0) + 1);
	}
	return [...counts].map(([form, count]) => ({ form, count }))
		.toSorted((a, b) => b.count - a.count || (a.form < b.form ? -1 : 1));
}

/**
 * Retirements, fences and custody records for storage kept in one process: every write happens
 * one at a time, so a fence orders against each write without a lock, and only this release's
 * sessions write, so no claim of an earlier release is ever open.
 */
export class MemoryCredentialFormStore implements CredentialFormStore {
	readonly #fences = new Map<CredentialForm, Date>();
	readonly #retirements = new Map<CredentialForm, Date>();
	readonly #custody = new Map<string, CustodyRecord>();

	constructor(
		private sealed: () => Promise<Iterable<SealedValue>>,
		private deps: {
			/**
			 * Writes `bytes` in place of `value` only while its column holds exactly `value.bytes`,
			 * changing nothing else of its row (`move`). True where it wrote it.
			 */
			move: (value: SealedValue & { column: MovableColumn }, bytes: Uint8Array) => boolean;
			assertLease: (lease: Lease) => void;
		},
	) {}

	/**
	 * Throws `CredentialFormFenced` where `bytes`, a value about to be written, is sealed under a
	 * fenced form, unless it is among `kept`, the values its row already holds: a value moved
	 * within its row, or copied, is already stored.
	 */
	admit(bytes: Uint8Array | undefined, kept: readonly (Uint8Array | undefined)[] = []): void {
		if (!bytes || kept.some(value => value && Buffer.from(value).equals(bytes))) return;
		this.#refuse(credentialForm(bytes));
	}

	/** Removes `attempt`'s record, where there is one: as the write that settles it lands. */
	settled(attempt: string | undefined): void {
		if (attempt) this.#custody.delete(attempt);
	}

	/** Whether `attempt`'s record stands unmarked, so what it got may still be stored. */
	unmarked(attempt: string): boolean {
		let record = this.#custody.get(attempt);
		return !!record && !record.unknownAt;
	}

	#refuse(form: CredentialForm): void {
		for (let fenced of this.#fences.keys()) {
			if (coveredBy(form, fenced)) {
				throw new CredentialFormFenced(`credentials sealed as ${form} are being retired`);
			}
		}
	}

	/** Records `intent`, as `intend` does, at once: for a write that records it with another. */
	recorded(intent: CustodyIntent | undefined): void {
		if (!intent) return;
		this.#refuse(intent.form);
		if (this.#custody.has(intent.attempt)) throw conflict(`attempt ${intent.attempt} is recorded`);
		// Kept in this process alone, whose attempts run as long as it does.
		this.#custody.set(intent.attempt, { ...intent, createdAt: new Date(), running: true });
	}

	async intend(intent: CustodyIntent) {
		this.recorded(intent);
	}

	async settle(attempt: string) {
		return this.#custody.delete(attempt);
	}

	async standing(attempt: string) {
		return this.#custody.has(attempt);
	}

	async unknown(attempt: string) {
		let record = this.#custody.get(attempt);
		if (record && !record.unknownAt) record.unknownAt = new Date();
		return !!record;
	}

	async custody() {
		return [...this.#custody.values()]
			.toSorted((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
			.map(record => ({ ...record }));
	}

	async retire(form: CredentialForm) {
		if (!this.#retirements.has(form)) this.#retirements.set(form, new Date());
		return new Date(this.#retirements.get(form)!);
	}

	async fence(form: CredentialForm) {
		let fenced = this.#fences.get(form);
		if (fenced) return { fencedAt: new Date(fenced) };
		if (!this.#retirements.has(form)) {
			throw conflict(`${form} is fenced only once its retirement has begun`);
		}
		this.#fences.set(form, new Date());
		return { fencedAt: new Date(this.#fences.get(form)!) };
	}

	async census(form: CredentialForm) {
		let values = [...await this.sealed()];
		let counts = (matches: (value: CredentialForm) => boolean) => {
			let found = new Map<SealedColumn, string[]>();
			for (let value of values) {
				if (!matches(credentialForm(value.bytes))) continue;
				found.set(value.column, [...found.get(value.column) ?? [], value.key]);
			}
			return [...found].map(([column, keys]): CensusCount => ({
				column,
				count: keys.length,
				rows: keys.toSorted().slice(0, NAMED_ROWS),
			}));
		};
		let retiring = this.#retirements.get(form);
		let fenced = this.#fences.get(form);
		let census: CredentialCensus = {
			form,
			...(retiring ? { retiringSince: new Date(retiring) } : {}),
			...(fenced ? { fencedAt: new Date(fenced) } : {}),
			sealed: counts(value => coveredBy(value, form)),
			unknown: counts(value => value === "unknown"),
			inUse: inUse(values),
			custody: (await this.custody()).filter(record => coveredBy(record.form, form)),
			legacyClaims: [],
			untagged: [],
		};
		return census;
	}

	async acknowledge(attempt: string, _stopped = false) {
		let record = this.#custody.get(attempt);
		if (!record) return "none" as const;
		if (!record.unknownAt) return "running" as const;
		this.#custody.delete(attempt);
		return "acknowledged" as const;
	}

	async acknowledgeLegacy(_sessionId: string) {
		return 0;
	}

	async quiesced() {
		return { resolved: 0 };
	}

	async unretire(form: CredentialForm) {
		this.#fences.delete(form);
		this.#retirements.delete(form);
	}

	async retiring() {
		return [...this.#retirements].toSorted((a, b) =>
			a[1].getTime() - b[1].getTime() || (a[0] < b[0] ? -1 : 1)
		).map(([form]) => form);
	}

	async unmoved(
		column: SealedColumn,
		forms: readonly CredentialForm[],
		after: string | undefined,
		limit: number,
	) {
		return [...await this.sealed()]
			.filter(value =>
				value.column === column && (after === undefined || value.key > after)
				&& forms.some(form => coveredBy(credentialForm(value.bytes), form))
			)
			.toSorted((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
			.slice(0, limit)
			.map(value => ({ ...value, bytes: new Uint8Array(value.bytes) }));
	}

	async move(value: SealedValue & { column: MovableColumn }, bytes: Uint8Array, lease?: Lease) {
		if (lease) this.deps.assertLease(lease);
		// Refused where its form is fenced, as every write of a sealed value is.
		this.#refuse(credentialForm(bytes));
		return this.deps.move(value, bytes);
	}
}
