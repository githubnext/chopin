/**
 * Runs an advisory best-effort notification after a durable write commits, waiting at most
 * `boundMs` so a stalled reply delays the caller by at most `boundMs` and any rejection is swallowed.
 */
export async function notifyWithin(
	notify: () => Promise<unknown>,
	boundMs: number,
): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let sent = Promise.resolve().then(notify).then(
		() => {},
		() => {},
	);
	await Promise.race([
		sent,
		new Promise<void>(resolve => {
			timer = setTimeout(resolve, boundMs);
		}),
	]);
	clearTimeout(timer);
}
