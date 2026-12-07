/**
 * Runs the channel batch read for held machine Planners alongside restoring Planner holds (which
 * waits for sealed logins to finish first) inside one `Promise.allSettled` barrier.
 *
 * Attaching both promises immediately prevents an early channel-read rejection from going unhandled
 * while `logins` is still pending, and guarantees `restore()` settles completely before any failure
 * propagates to lease release and storage shutdown.
 */
export async function restoreHeldChannels<C>(input: {
	logins: Promise<unknown>;
	channels: () => Promise<Map<string, C>>;
	restore: () => Promise<void>;
}): Promise<Map<string, C>> {
	let [channelsResult, restoreResult] = await Promise.allSettled([
		input.channels(),
		input.logins.then(() => input.restore()),
	]);
	if (restoreResult.status === "rejected") throw restoreResult.reason;
	if (channelsResult.status === "rejected") throw channelsResult.reason;
	return channelsResult.value;
}
