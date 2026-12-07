/**
 * Runs asynchronous WebSocket admission and rechecks readiness/lease/cancellation synchronously
 * immediately before calling `upgrade()`, so a drain, writer-lease loss, or request abandonment
 * that lands while `admit()` awaits storage or GitHub can never complete a WebSocket upgrade.
 */
export async function guardedUpgrade<T>(input: {
	mayUpgrade: () => boolean;
	admit: () => Promise<T>;
	upgrade: (admitted: T) => Response | undefined;
}): Promise<Response | undefined> {
	if (!input.mayUpgrade()) {
		return new Response("server is not ready for handover upgrades", {
			status: 503,
			headers: { "cache-control": "no-store", "retry-after": "1" },
		});
	}
	let admitted = await input.admit();
	if (!input.mayUpgrade()) {
		return new Response("server is no longer ready for handover upgrades", {
			status: 503,
			headers: { "cache-control": "no-store", "retry-after": "1" },
		});
	}
	return input.upgrade(admitted);
}
