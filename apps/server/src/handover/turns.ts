/**
 * What a stopping process does about the turns running now: it keeps serving, gives them until a
 * bound to finish, and then hands each one it can to the next process, which takes it back (a remote
 * client that offered `turn-handover`), and cuts off the rest with a notice. A turn cut off is never
 * run again here, because it may already have changed the document.
 */
export type Turns<Chat> = {
	/** The chats with a turn running now. */
	busy(): Chat[];
	/** Cuts the running turn off, with the notice its Chat records. */
	interrupt(chat: Chat): void;
	/** Resolves when the turn has ended. */
	settled(chat: Chat): Promise<unknown>;
	/** Called once, before the first turn is handed over or cut off. */
	beforeInterrupt(): void;
	/**
	 * Hands the running turn to the next process instead of cutting it off, and says whether it did;
	 * one it did not is cut off.
	 */
	handOver?(chat: Chat): Promise<boolean>;
};

export type TurnWait = {
	waitMs: number;
	/** How long the notice of a cut-off turn is given to be recorded. */
	settleMs?: number;
	poll?: number;
};

/** Returns how many turns were cut off. */
export async function finishTurns<Chat>(turns: Turns<Chat>, wait: TurnWait): Promise<number> {
	let deadline = Date.now() + wait.waitMs;
	while (turns.busy().length > 0 && Date.now() < deadline) {
		await new Promise(resolve => setTimeout(resolve, wait.poll ?? 25));
	}
	let running = turns.busy();
	if (running.length === 0) return 0;
	turns.beforeInterrupt();
	let handed = await Promise.all(
		running.map(chat => turns.handOver?.(chat).catch(() => false) ?? false),
	);
	let cut = running.filter((_, at) => !handed[at]);
	if (cut.length === 0) return 0;
	for (let chat of cut) turns.interrupt(chat);
	let timer: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([
		Promise.allSettled(cut.map(chat => turns.settled(chat))),
		new Promise(resolve => {
			timer = setTimeout(resolve, wait.settleMs ?? 2_000);
		}),
	]);
	clearTimeout(timer);
	return cut.length;
}
