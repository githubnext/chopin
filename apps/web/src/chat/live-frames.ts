import { FrameBatch } from "./frame-batch";

import type { Chat as Wire } from "@chopin/protocol";
import type { ThreadsAction } from "./threads/thread-model";
import type { TranscriptAction } from "./transcript-state";

/** Applies an action to Chat's transcript or to its threads, at once. */
export type ApplyLive = {
	transcript(action: TranscriptAction): void;
	threads(action: ThreadsAction): void;
};

/** Streamed text and a tool call's report wait for the next frame; a failed call is an error. */
function batched(frame: Wire.InThreadFrame): boolean {
	return frame.kind === "chat:delta"
		|| frame.kind === "chat:tool" && frame.activity.status !== "failed";
}

/**
 * How Chat applies what its socket sends. Streamed text and tool reports, in Chat and in its
 * threads, wait for the next animation frame (`FrameBatch`). Everything else given to the
 * transcript or the threads (`transcript`, `threads`) applies what waits first, so each takes its
 * frames in the order they arrived: a history after the deltas before it, a turn's end, an error
 * or a Stop at once. An ask's reply (a thread opened) applies in its own microtask, before the
 * socket's next frame, so it keeps its place too.
 */
export class LiveFrames {
	#apply: ApplyLive;
	#batch: FrameBatch;

	constructor(apply: ApplyLive, batch = new FrameBatch()) {
		this.#apply = apply;
		this.#batch = batch;
	}

	/** Applies `action` to the transcript, after what waits. */
	readonly transcript = (action: TranscriptAction): void => {
		this.#batch.now(() => this.#apply.transcript(action));
	};

	/** Applies `action` to the threads, after what waits. */
	readonly threads = (action: ThreadsAction): void => {
		this.#batch.now(() => this.#apply.threads(action));
	};

	/** A piece of a message being written, and with it what it says of the turn. */
	delta(frame: Wire.Delta): void {
		this.#batch.later(() => {
			this.#apply.transcript({
				kind: "delta",
				id: frame.id,
				text: frame.text,
				...(frame.at === undefined ? {} : { at: frame.at }),
			});
			if (frame.text.trim()) this.#apply.transcript({ kind: "responded" });
		});
	}

	/** A tool call's report. */
	tool(frame: Wire.Tool): void {
		let action: TranscriptAction = { kind: "tool", entryId: frame.entry, activity: frame.activity };
		if (batched(frame)) this.#batch.later(() => this.#apply.transcript(action));
		else this.transcript(action);
	}

	/** A thread's frame. */
	inThread(frame: Wire.InThread): void {
		if (batched(frame.frame)) {
			this.#batch.later(() => this.#apply.threads({ kind: "in-thread", frame }));
		} else this.threads({ kind: "in-thread", frame });
	}

	/** Stop, in Chat or a thread: what arrived before it is drawn at once, then `send` asks. */
	stop(send: () => void): void {
		this.#batch.now(send);
	}

	/** Applies what waits: the socket that sent it is going. */
	flush(): void {
		this.#batch.flush();
	}
}
