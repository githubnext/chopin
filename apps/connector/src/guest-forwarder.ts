import { randomBytes, timingSafeEqual } from "node:crypto";
import { connect, createServer, type Server, type Socket } from "node:net";
import { later } from "./background";
import { LAUNCH_LINE } from "./sandbox-proxy";

/** How long a connection may take to send its launch's line before it is closed. */
export const FIRST_LINE_MS = 5_000;

/** How many connections may wait to name their launch at once; one more is closed at once. */
export const UNNAMED_CONNECTIONS = 64;

/** The most a launch's line may take, its end included: a longer one is closed undecoded. */
const LINE_LIMIT = 128;

/** Where a launch's connections go: the host's proxy for its slot. */
export type ProxyAddress = { host: string; port: number };

export type Forwarder = {
	/** The loopback port it listens on, which the session helper relays each launch's connections to. */
	port: number;
	/**
	 * A new relay secret for `launch`, whose connections go to `proxy` from now on: given only to the
	 * session helper, which opens each of the launch's connections with `${LAUNCH_LINE}${secret}\n`.
	 */
	add(launch: string, proxy: ProxyAddress): string;
	/**
	 * Ends `launch`: before this returns, every connection of it is closed, the one still dialling its
	 * proxy too, and from now on its secret is refused.
	 */
	drop(launch: string): void;
	/** Stops listening, and ends every launch. */
	close(): Promise<void>;
};

type Relayed = { secret: Buffer; proxy: ProxyAddress; sockets: Set<Socket> };

/**
 * The guest's loopback port through which a Windows guest's launches reach the host's proxy. The
 * session helper relays a launch's connections out of its network compartment to this port, opening
 * each with the launch's line. A connection whose line names a live launch's secret has exactly that
 * line dropped and every byte after it, those that came with the line included, relayed unchanged
 * both ways to that launch's proxy, which checks the launch's own proxy authentication; nothing the
 * connection carries chooses where it goes. Anything else is closed before a byte reaches the host:
 * no line within `firstLineMs`, a line that isn't a launch's line, one over 128 bytes, a secret no
 * live launch holds, or a connection beyond `UNNAMED_CONNECTIONS` waiting to name its launch. This
 * process keeps the secrets in its memory alone: it never logs or writes one, and passes each only to
 * the session helper, which keeps it in its own state, which only SYSTEM and the Administrators read,
 * while it relays for the launch.
 */
export function startForwarder(
	options: { listen?: { host: string; port: number }; firstLineMs?: number } = {},
): Promise<Forwarder> {
	let launches = new Map<string, Relayed>();
	let unnamed = 0;
	/** The live launch whose secret is `given`, every live secret compared in full. */
	let find = (given: string) => {
		let bytes = Buffer.from(given, "latin1");
		let found: Relayed | undefined;
		for (let relayed of launches.values()) {
			if (relayed.secret.length === bytes.length && timingSafeEqual(relayed.secret, bytes)) {
				found = relayed;
			}
		}
		return found;
	};
	let drop = (launch: string) => {
		let relayed = launches.get(launch);
		launches.delete(launch);
		for (let socket of relayed?.sockets ?? []) socket.destroy();
	};
	let server: Server = createServer({ allowHalfOpen: true }, client => {
		client.on("error", () => client.destroy());
		if (unnamed >= UNNAMED_CONNECTIONS) {
			client.destroy();
			return;
		}
		unnamed++;
		let named = false;
		let settle = () => {
			if (!named) unnamed--;
			named = true;
		};
		let buffered = Buffer.alloc(0);
		let refuse = () => {
			settle();
			client.off("data", onData);
			client.destroy();
		};
		let waiting = later(
			"close a connection that never named its launch",
			options.firstLineMs ?? FIRST_LINE_MS,
			refuse,
		);
		client.once("close", () => (clearTimeout(waiting), settle()));
		// One that ends before it names its launch never will.
		client.once("end", () => {
			if (!named) refuse();
		});
		let onData = (chunk: Buffer) => {
			buffered = Buffer.concat([buffered, chunk]);
			let newline = buffered.subarray(0, LINE_LIMIT).indexOf(0x0a);
			if (newline < 0) {
				if (buffered.length >= LINE_LIMIT) refuse();
				return;
			}
			let line = buffered.subarray(0, newline).toString("latin1");
			let relayed = line.startsWith(LAUNCH_LINE) ? find(line.slice(LAUNCH_LINE.length)) : undefined;
			if (!relayed) return refuse();
			settle();
			clearTimeout(waiting);
			client.off("data", onData);
			client.pause();
			// Held with its launch before its proxy is dialled, so the launch's end closes the dial too.
			relayed.sockets.add(client);
			let upstream = connect({ ...relayed.proxy, allowHalfOpen: true });
			relayed.sockets.add(upstream);
			let sockets = relayed.sockets;
			client.once("close", () => (sockets.delete(client), upstream.destroy()));
			upstream.once("close", () => (sockets.delete(upstream), client.destroy()));
			upstream.on("error", () => upstream.destroy());
			let rest = buffered.subarray(newline + 1);
			if (rest.length) upstream.write(rest);
			client.pipe(upstream);
			upstream.pipe(client);
		};
		client.on("data", onData);
	});
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		let { host, port } = options.listen ?? { host: "127.0.0.1", port: 0 };
		server.listen(port, host, () => {
			server.off("error", reject);
			resolve({
				port: (server.address() as { port: number }).port,
				add(launch, proxy) {
					drop(launch);
					let secret = randomBytes(32).toString("base64url");
					launches.set(launch, {
						secret: Buffer.from(secret, "latin1"),
						proxy,
						sockets: new Set(),
					});
					return secret;
				},
				drop,
				close: () =>
					new Promise<void>(done => {
						for (let launch of launches.keys()) drop(launch);
						server.close(() => done());
					}),
			});
		});
	});
}
