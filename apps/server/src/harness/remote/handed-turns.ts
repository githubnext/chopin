/**
 * Turns the process before this one handed over (`turn-handover`), as this process rebuilt them
 * from their link holds. Each is taken back at most once, when its client resumes naming it, or
 * ended honestly: when its client comes back without it, when its session ends, or when nobody
 * took it back by its deadline.
 */

import type { JsonValue, PlannerHeldTurn } from "../../storage/model";

/** Why a handed-over turn ended without being taken back. */
export type HandedTurnEnd =
	/** No client took it back by its deadline. */
	| "deadline"
	/**
	 * No client took it back by its deadline, and the person it runs for isn't signed in to Chopin
	 * now: what is missing is their sign-in, not their machine.
	 */
	| "signed-out"
	/** Its client came back without it. */
	| "unnamed"
	/** Its session ended, or the turn could not be taken back. */
	| "ended";

export type HandedTurnInit = {
	channelId: string;
	sessionId: string;
	held: PlannerHeldTurn;
	/** The hold it came from: only that account, on that machine, may take it back. */
	userId: string;
	machineId?: string;
	login: string;
	/**
	 * Whether it may be taken back: the hold's row was rewritten without it, so no later process can
	 * take it back a second time. One that may not is only ended, saying what its writes came to.
	 */
	adoptable: boolean;
	/** When it ends if nobody took it back. */
	until: Date;
	/** Whether the person it runs for holds a sign-in here now, as its deadline asks. */
	signedIn?: () => boolean;
	/** Where they sign in again: the server's configured origin. */
	origin?: string;
};

/** A turn handed on to the next process: what that process takes back, and how to call it off. */
export type HandedOn = {
	held: PlannerHeldTurn;
	/** Its hold could not be written: its client is told to abort it. */
	abandon(): void;
};

export class HandedTurn {
	readonly channelId: string;
	readonly sessionId: string;
	readonly held: PlannerHeldTurn;
	readonly userId: string;
	readonly machineId: string | undefined;
	readonly login: string;
	readonly adoptable: boolean;
	readonly until: Date;
	readonly origin: string | undefined;
	state: "waiting" | "adopted" | "ended" = "waiting";
	/** Why it ended, once it has without being taken back. */
	why: HandedTurnEnd | undefined;
	/**
	 * Settles once the document's Chat has opened with it: `true` when Chat holds the turn open for
	 * its client, so a `resume` naming it may be answered, `false` when Chat ended it.
	 */
	readonly opened = Promise.withResolvers<boolean>();
	#adopted: (() => void) | undefined;
	#ended: ((why: HandedTurnEnd) => void) | undefined;
	/** What else hears that it ended: its session's link, which lets a session kept only for it go. */
	#done: (() => void)[] = [];
	/** How its session lets go of it once taken back, if Chat cannot go on with it. */
	#abandon: (() => void) | undefined;
	/** How its session hands it to the next process while this process's harness has not taken it. */
	#handOn: ((withinMs: number, chat: JsonValue) => HandedOn | undefined) | undefined;
	#timer: ReturnType<typeof setTimeout> | undefined;

	constructor(init: HandedTurnInit) {
		this.channelId = init.channelId;
		this.sessionId = init.sessionId;
		this.held = init.held;
		this.userId = init.userId;
		this.machineId = init.machineId;
		this.login = init.login;
		this.adoptable = init.adoptable;
		this.until = init.until;
		this.origin = init.origin;
		if (!init.adoptable) {
			this.state = "ended";
			this.why = "ended";
			this.opened.resolve(false);
			return;
		}
		this.#timer = setTimeout(
			() => this.end(init.signedIn?.() === false ? "signed-out" : "deadline"),
			Math.max(0, init.until.getTime() - Date.now()),
		);
		this.#timer.unref?.();
	}

	/** Chat holds the turn open: it hears when the client takes it back, or that it ended. */
	bind(adopted: () => void, ended: (why: HandedTurnEnd) => void): void {
		this.#adopted = adopted;
		this.#ended = ended;
		if (this.state === "waiting") this.opened.resolve(true);
	}

	/** Chat could not hold the turn open: it ended it itself. */
	refuse(): void {
		this.end("ended");
	}

	/** Runs `then` once the turn has ended without being taken back. */
	whenEnded(then: () => void): void {
		if (this.state === "ended") then();
		else if (this.state === "waiting") this.#done.push(then);
	}

	/** Runs `then` if Chat cannot go on with the turn its client took back (`abandon`). */
	whenAbandoned(then: () => void): void {
		this.#abandon = then;
	}

	/**
	 * Chat is done with the turn it went on with: its session lets go of it if this process's harness
	 * never took it, telling its client to abort it.
	 */
	abandon(): void {
		let abandon = this.#abandon;
		this.#abandon = undefined;
		abandon?.();
	}

	/** Runs `then` to hand the turn its client took back to the next process (`handOn`). */
	whenHandedOn(then: (withinMs: number, chat: JsonValue) => HandedOn | undefined): void {
		this.#handOn = then;
	}

	/**
	 * The process is restarting before its harness took the turn its client took back: its session
	 * hands it to the next process as it was handed to this one, with `chat`, Chat's part of it now.
	 * Undefined when it cannot, because the harness took it meanwhile or it ended.
	 */
	handOn(withinMs: number, chat: JsonValue): HandedOn | undefined {
		return this.#handOn?.(withinMs, chat);
	}

	/** The client took the turn back. Says whether it could: it was still waiting. */
	adopt(): boolean {
		if (this.state !== "waiting") return false;
		this.state = "adopted";
		this.#done = [];
		clearTimeout(this.#timer);
		this.#adopted?.();
		return true;
	}

	/** The turn ends without its client taking it back; Chat says so. */
	end(why: HandedTurnEnd): void {
		if (this.state !== "waiting") return;
		this.state = "ended";
		this.why = why;
		clearTimeout(this.#timer);
		this.opened.resolve(false);
		this.#ended?.(why);
		for (let then of this.#done.splice(0)) then();
	}
}

let turns = new Map<string, HandedTurn>();

/** Records a turn this process rebuilt, replacing any earlier one of its document. */
export function registerHandedTurn(turn: HandedTurn): void {
	turns.get(turn.channelId)?.end("ended");
	turns.set(turn.channelId, turn);
}

/** The handed-over turn of a document, while this process still holds it. */
export function handedTurn(channelId: string): HandedTurn | undefined {
	return turns.get(channelId);
}

/** Forgets a document's handed-over turn once Chat is done with it. */
export function forgetHandedTurn(turn: HandedTurn): void {
	if (turns.get(turn.channelId) === turn) turns.delete(turn.channelId);
}

/** Every document with a handed-over turn this process still holds. */
export function handedTurnChannels(): string[] {
	return [...turns.keys()];
}
