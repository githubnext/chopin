import { useTransitionPresence } from "@chopin/editor/transition-presence";

import type { Session } from "@chopin/protocol";
import type { SessionTone } from "./session-status";

/**
 * The light that travels the edge of what waits for the document's machine (Chat's composer, a
 * queued build's card) while the server says the machine is on its way: `waiting` in line, or
 * under way (`starting`, `connecting`). Only the server's runner phase (`session:runner`) moves
 * it, never a timer.
 */
export type MachineLight = "waiting" | "starting" | "connecting";

/** What the edge draws: the light, or `ready`, the one ring that settles once the machine is ready. */
export type MachineLightDrawn = MachineLight | "ready";

/** How long the ready ring takes to fade back to the edge: `--duration-linger`. */
export const MACHINE_READY_MS = 600;

/**
 * Whether the light is on, and whether a light going out now goes out as the machine being ready.
 *
 * `phase` is the server's word of the document's runner, `tone` that of the words drawn beside the
 * light (none where nothing is drawn), and `arrived` that the work waiting on the machine has it
 * already (its Planner attached, its build started), whatever the runner's word says yet. The light
 * is on while the machine is on its way, the words say so in the neutral tone, and nothing has
 * arrived. It goes out as ready only where the machine or the work says so and no word warns or
 * says it failed, so a failure never plays the ready ring.
 */
export function machineLight(
	phase: Session.Runner["phase"] | undefined,
	tone: SessionTone | undefined,
	arrived: boolean,
): { light?: MachineLight; ready: boolean } {
	let ready = (phase === "ready" || arrived) && tone !== "warning" && tone !== "danger";
	if (phase === "ready" || phase === undefined || tone !== "neutral" || arrived) return { ready };
	return { light: phase, ready };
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
