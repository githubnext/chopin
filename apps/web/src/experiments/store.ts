import type {
	InvestigationChild,
	InvestigationSummary,
	PublishedInvestigation,
} from "@chopin/experiment/records";
import { experimentRequest } from "./api";
import { sameJson } from "../same-json";
import type { Wire } from "../wire";
import type { SelectionPatch } from "@chopin/experiment";

export class ExperimentStore {
	#listeners = new Set<() => void>();
	#version = 0;
	#controller = new AbortController();
	#request = 0;
	#details = new Map<string, number>();
	items: InvestigationSummary[] = [];
	values = new Map<string, PublishedInvestigation>();
	error = "";
	#published = new Set<string>();
	constructor(
		readonly documentId: string,
		private onPublished: (child: InvestigationChild) => void = () => {},
	) {}
	readonly snapshot = () => this.#version;
	readonly subscribe = (listener: () => void) => {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	};
	changed() {
		this.#version++;
		for (let listener of this.#listeners) listener();
	}
	get(id: string) {
		return this.values.get(id);
	}
	async refresh() {
		let request = ++this.#request;
		let controller = this.#controller;
		try {
			let result = await experimentRequest<{ experiments: InvestigationSummary[] }>(
				`/api/documents/${this.documentId}/experiments`,
				undefined,
				this.#controller.signal,
			);
			if (request !== this.#request) return;
			// The same list again is not news: publishing it renders the whole room for nothing.
			if (this.error || !sameJson(this.items, result.experiments)) {
				this.items = result.experiments;
				this.error = "";
				this.changed();
			}
			for (let item of result.experiments) {
				if (item.decisionCount && !this.values.has(item.id)) void this.load(item.id);
			}
			for (let [id, value] of this.values) {
				if (result.experiments.find(item => item.id === id)?.revision !== value.revision) {
					void this.load(id);
				}
			}
		} catch (error) {
			if (
				controller === this.#controller && !controller.signal.aborted && request === this.#request
			) {
				let message = String((error as Error).message);
				if (this.error !== message) {
					this.error = message;
					this.changed();
				}
			}
		}
	}
	async load(id: string) {
		let controller = this.#controller;
		let sequence = (this.#details.get(id) ?? 0) + 1;
		this.#details.set(id, sequence);
		try {
			let value = await experimentRequest<PublishedInvestigation>(
				`/api/documents/${this.documentId}/experiments/${id}`,
				undefined,
				this.#controller.signal,
			);
			if (this.#details.get(id) !== sequence) return;
			this.#accept(value);
		} catch (error) {
			if (controller === this.#controller && !controller.signal.aborted) {
				this.error = String((error as Error).message);
				this.changed();
			}
		}
	}
	/** Who hears that this page asked to run an investigation, and whether the server refused it. */
	#runs = new Set<(event: "asked" | "refused", attempt: number) => void>();
	/** The last run or retry this page asked for, counted from 1. */
	#attempts = 0;
	/**
	 * Calls `listener` as this page runs or retries an investigation, and if that is refused, with
	 * the attempt each is about: runs can overlap, and a refusal ends only its own attempt's ask.
	 */
	onRun(listener: (event: "asked" | "refused", attempt: number) => void): () => void {
		this.#runs.add(listener);
		return () => this.#runs.delete(listener);
	}
	#heard(event: "asked" | "refused", attempt: number) {
		for (let listener of this.#runs) {
			try {
				listener(event, attempt);
			} catch (err) {
				console.error("[experiments] run listener failed:", err);
			}
		}
	}
	async action(id: string, action: string, body: unknown) {
		let attempt = action === "run" || action === "retry" ? ++this.#attempts : undefined;
		if (attempt !== undefined) this.#heard("asked", attempt);
		let value = await experimentRequest<PublishedInvestigation>(
			`/api/documents/${this.documentId}/experiments${id ? `/${id}` : ""}${
				action ? `/${action}` : ""
			}`,
			body,
		).catch(error => {
			if (attempt !== undefined) this.#heard("refused", attempt);
			throw error;
		});
		this.#accept(value);
		void this.refresh();
		return value;
	}
	#accept(value: PublishedInvestigation) {
		let current = this.values.get(value.id);
		if (current && value.revision < current.revision) return this.changed();
		this.values.set(value.id, value);
		// Navigation learns of a child only when this session watched it arrive.
		if (current && !current.child && value.child && !this.#published.has(value.id)) {
			this.#published.add(value.id);
			this.onPublished(value.child);
		}
		this.changed();
	}
	connect(wire?: Wire) {
		this.#controller = new AbortController();
		let off = wire?.on("experiment:changed", () => void this.refresh());
		void this.refresh();
		let timer = setInterval(() => void this.refresh(), 20_000);
		return () => {
			off?.();
			clearInterval(timer);
			this.#controller.abort();
		};
	}
	async change(id: string, view: string, patch: SelectionPatch) {
		try {
			await this.action(id, "state", { view, patch });
		} finally {
			await this.load(id);
		}
	}
	async place(id: string, view: string, decision?: string, remove = false) {
		await this.action(id, "placement", { view, ...(decision ? { decision } : {}), remove });
	}
}
