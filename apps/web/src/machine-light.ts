import { useTransitionPresence } from "@chopin/editor/transition-presence";

import type { Session } from "@chopin/protocol";
import type { BuildRequest } from "@chopin/protocol/implementation";
import type { SessionTone } from "./session-status";

/**
 * The light that travels the edge of what waits for the document's machine (Chat's composer, a
 * comment sent to chopin, a queued build's card) while the server says the machine is on its way:
 * `waiting` in line, or under way (`starting`, `connecting`). It starts only from the person's own
 * ask in this page (a message or comment sent to chopin, an answer saved to a card chopin asked,
 * Build, an investigation run, Retry), never because the page opened, reconnected or the
 * document was edited; then only the server's runner phase (`session:runner`) moves it, never a
 * timer.
 */
export type MachineLight = "waiting" | "starting" | "connecting";

/** What the edge draws: the light, or `ready`, the one ring that settles once the machine is ready. */
export type MachineLightDrawn = MachineLight | "ready";

/** How long the ready ring takes to fade back to the edge: `--duration-linger`. */
export const MACHINE_READY_MS = 600;

/** What the light reads: the room's word of the machine, and the words drawn beside the light. */
export type MachineFacts = {
	/** The server's word of the document's runner (`session:runner`). */
	phase: Session.Runner["phase"] | undefined;
	/** The tone of the words drawn beside the light; none where nothing is drawn. */
	tone: SessionTone | undefined;
	/** The work waiting on the machine has it already: its Planner attached, or its build started. */
	arrived: boolean;
	/** The room's socket is connected now, so what it last said of the machine is current. */
	connected: boolean;
	/** The person asked for the machine from this page, and that ask hasn't ended. */
	asked: boolean;
};

/**
 * Whether the light is on, and whether a light going out now goes out as the machine being ready.
 * The light is on while the person's ask stands, the room is connected, the machine is on its way,
 * the words say so in the neutral tone, and nothing has arrived. It goes out as ready only while
 * the room is connected,
 * the machine or the work says so, and no word warns or says it failed, so a failure or a lost
 * connection never plays the ready ring.
 */
export function machineLight(
	{ phase, tone, arrived, connected, asked }: MachineFacts,
): { light?: MachineLight; ready: boolean } {
	if (!connected) return { ready: false };
	let ready = (phase === "ready" || arrived) && tone !== "warning" && tone !== "danger";
	if (!asked || phase === "ready" || phase === undefined || tone !== "neutral" || arrived) {
		return { ready };
	}
	return { light: phase, ready };
}

/**
 * The light on a build's card: on while the build is queued for the document's machine and the
 * machine is on its way (its placement words, or _Queued_, in the neutral tone where none is
 * given). It goes out as ready only once the build starts there: a build can stay queued on a
 * ready machine, waiting for room on it, and that is no arrival.
 */
export function buildCardLight(
	{ phase, build, tone, connected, asked }: {
		phase: Session.Runner["phase"] | undefined;
		/** The state of the build the card shows, if one is under way or queued. */
		build: BuildRequest["state"] | undefined;
		/** The tone of the card's placement line, where it has one. */
		tone: SessionTone | undefined;
		connected: boolean;
		/** The person asked for this build from this page: they pressed Build, and it is theirs. */
		asked: boolean;
	},
): { light?: MachineLight; ready: boolean } {
	let started = build === "starting" || build === "running";
	let facts = machineLight({
		phase,
		tone: build === "queued" ? tone ?? "neutral" : undefined,
		arrived: started,
		connected,
		asked,
	});
	return { ...facts, ready: started && facts.ready };
}

/**
 * Whether a Save of a Decision card's answer asks for the document's machine: the server took it,
 * and chopin asked the card, so its answer is the Planner's to act on. A card a person asked starts
 * nothing, and a refused Save (stale, invalid, or already resolved) asks for nothing.
 */
export function savedAnswerAsks(
	reply: { ok: boolean },
	origin: "planner" | "conversation" | "human" | undefined,
): boolean {
	return reply.ok && origin === "planner";
}

/**
 * What the edge draws now. The light goes out the moment it is off; where the machine is `ready`
 * it first closes into one ring that fades over `MACHINE_READY_MS`. Reduced motion has no ring.
 */
export function useMachineLight(
	{ light, ready }: { light?: MachineLight; ready: boolean },
): MachineLightDrawn | undefined {
	let presence = useTransitionPresence(light, MACHINE_READY_MS, !ready);
	if (presence.phase === "closed") return undefined;
	return presence.phase === "closing" ? "ready" : presence.value;
}
