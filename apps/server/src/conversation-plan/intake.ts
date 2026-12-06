/**
 * A socket's line of frames waiting to be let in, apart from the rest of opening a document, as it depends on nothing
 * else of the server: what a page sends at once is measured against it.
 */

/** The most frames a socket may have waiting to be let in (`inTurn`), and bytes of them. */
export const INTAKE_FRAMES = 256;
export const INTAKE_BYTES = 16 * 1024 * 1024;

/** A socket's line of frames waiting to be let in (`inTurn`). */
export type Intake = { intake?: Promise<void>; waiting?: number; waitingBytes?: number };

/**
 * A socket's frame of `size` bytes, let in (`admit`) only once the frame it sent before has been let
 * in and has started being handled, then handled: a socket's frames are taken in the order they
 * came, however long one waited to be let in (an access check, a document still opening). One that
 * is not let in holds up nothing. Resolves false, taking nothing, when the socket already has
 * `INTAKE_FRAMES` frames or `INTAKE_BYTES` waiting: its caller closes it, as one sending too fast.
 */
export async function inTurn<T>(
	socket: Intake,
	size: number,
	admit: () => Promise<T | undefined>,
	handle: (admitted: T) => Promise<void>,
): Promise<boolean> {
	let waiting = socket.waiting ?? 0;
	let bytes = socket.waitingBytes ?? 0;
	if (waiting >= INTAKE_FRAMES || bytes + size > INTAKE_BYTES) return false;
	socket.waiting = waiting + 1;
	socket.waitingBytes = bytes + size;
	let turn = Promise.withResolvers<void>();
	let before = socket.intake;
	socket.intake = turn.promise;
	let admitted: T | undefined;
	try {
		await before;
		admitted = await admit();
	} finally {
		socket.waiting = (socket.waiting ?? 1) - 1;
		socket.waitingBytes = (socket.waitingBytes ?? size) - size;
		// The next frame is let in after this one's handling has started, never before.
		turn.resolve();
	}
	if (admitted !== undefined) await handle(admitted);
	return true;
}
