import * as Rooms from "../rooms";

import type * as Service from "../plan/service";
import type * as Chat from "./service";

export type Instruction = { handle: string; text: string; said: string; about?: Chat.Instruction };

export type ServerInstructionDeps = {
	agent: boolean;
	/**
	 * Whether the document's Planner runs each turn on the AI accounts of whoever caused it: a turn
	 * no person can be named for is then not started at all, as it would only say it ran no model.
	 */
	perPerson?: (channelId: string) => boolean;
	unavailable: (channelId: string) => boolean;
	/** The channel's existing Planner owner, if one is bound. */
	owner: (
		channelId: string,
	) => Promise<{ repository: Chat.Room["repository"]; release: () => void } | undefined>;
	transition: <T>(channelId: string, action: () => Promise<T>) => Promise<T>;
	/** Attach the document to a held room, reopening it if it was evicted. */
	open: (room: Rooms.Room) => Promise<Service.Plan>;
	conversation: (
		room: Rooms.Room,
		claimantSessionId: string | undefined,
		repository: Chat.Room["repository"],
	) => Chat.Room;
	instruct: (context: Chat.Room, instruction: Instruction) => void | Promise<void>;
	evict: (room: Rooms.Room) => void;
};

/**
 * Start a Planner turn nobody typed, and say whether Chat accepted it (started or queued), or
 * already showed the notice of the turn its stable `about.notice` id names.
 * It runs only under the document's existing Planner owner and never claims one, so nobody's
 * credentials are taken for it; not even those of a person whose saved Decision answer makes it
 * their request (`about.requester`). A room evicted since is reopened.
 */
export async function serverInstruction(
	deps: ServerInstructionDeps,
	channelId: string,
	composed: (plan: Service.Plan) => Instruction | undefined,
): Promise<boolean> {
	if (!deps.agent || deps.unavailable(channelId)) return false;
	let compose = (plan: Service.Plan) => {
		let instruction = composed(plan);
		return instruction && (named(instruction.about) || !deps.perPerson?.(channelId))
			? instruction
			: undefined;
	};
	let opened = Rooms.get(channelId)?.plan;
	if (opened && !compose(opened)) return false;
	let binding = await deps.owner(channelId);
	if (!binding) return false;
	let repository = binding.repository;
	binding.release();
	return deps.transition(channelId, async () => {
		await Rooms.get(channelId)?.closing;
		let held = Rooms.hold(channelId);
		let release = () => {
			held.release();
			deps.evict(held.room);
		};
		let running = false;
		try {
			let current = await deps.open(held.room);
			let instruction = compose(current);
			if (!instruction) return false;
			let context = deps.conversation(held.room, undefined, repository);
			// Its notice already shows: it started before a restart, and is not started again.
			let notice = instruction.about?.notice;
			if (notice && context.chat.entries.some(entry => entry.id === notice)) return true;
			let before = context.chat.running;
			let waiting = context.chat.waiting.length;
			await deps.instruct(context, instruction);
			if (context.chat.running) {
				running = true;
				void context.chat.running.finally(release).catch(() => {});
			}
			return (!!context.chat.running && context.chat.running !== before)
				|| context.chat.waiting.length > waiting;
		} finally {
			if (!running) release();
		}
	});
}

/** Whether a turn names the person who caused it, in any of the ways an instruction can. */
function named(about: Chat.Instruction | undefined): boolean {
	return !!(about?.payer || about?.payerId || about?.requester || about?.answered);
}
