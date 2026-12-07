/**
 * A loopback port nothing holds now, for a server a test starts in a process of its own. The kernel picks
 * it, so tests running at once on one machine don't start their servers on the same port.
 */
export function freePort(): number {
	let probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
	let port = probe.port;
	probe.stop(true);
	return port;
}
