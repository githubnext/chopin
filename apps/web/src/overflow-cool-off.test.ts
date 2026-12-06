/**
 * A page from before the editor sent its backlog a window at a time can send more frames, after an outage, than the
 * server's intake holds while the document opens. The server closes its socket (4429) and turns the tab away for a
 * while with an answer to try again later. This runs a page's own connection, as old pages run it, against the
 * server's intake and its turning away (each the server's own code), with the document still opening when the backlog
 * arrives and open, kept so by another member, when the page comes back.
 */

import { afterEach, expect, it } from "bun:test";

import { inTurn } from "../../server/src/conversation-plan/intake";
import { buildOf, cooling, Overflowed } from "../../server/src/socket/overflowed";
import { Wire } from "./wire";

import type { Server } from "bun";
import type { Intake } from "../../server/src/conversation-plan/intake";
import type { Tab } from "../../server/src/socket/overflowed";
import type { Status } from "./wire";

type Data = { intake: Intake; tab: Tab; closed?: boolean };

let servers: Array<Server<Data>> = [];
let wires: Wire[] = [];

afterEach(() => {
	for (let wire of wires) wire.dispose();
	wires = [];
	for (let server of servers) server.stop(true);
	servers = [];
});

async function until(check: () => boolean, label: string, ms = 20_000): Promise<void> {
	for (let i = 0; i < ms / 10; i++) {
		if (check()) return;
		await Bun.sleep(10);
	}
	throw new Error(`timed out waiting for ${label}`);
}

it(
	"an older page's backlog, closed with 4429, is turned away with growing waits and no reload, and lands once the document is open",
	async () => {
		let overflowed = new Overflowed({ ms: 3_000 });
		let open = Promise.withResolvers<void>();
		let turnedAway: number[] = [];
		let upgrades = 0;
		let closes: number[] = [];
		let server = Bun.serve<Data>({
			port: 0,
			hostname: "127.0.0.1",
			fetch(req, self) {
				let url = new URL(req.url);
				// The person and sign-in admission checked, the document, and the page's build.
				let tab: Tab = {
					principalId: "U_ana",
					sessionId: "S_ana",
					room: "doc",
					build: buildOf(url.searchParams.get("build")),
				};
				let cool = cooling(overflowed, tab);
				if (cool) {
					if (req.headers.get("x-chopin-socket-probe") === "1") turnedAway.push(performance.now());
					return cool;
				}
				if (req.headers.get("x-chopin-socket-probe") === "1") {
					return new Response(null, { status: 204 });
				}
				upgrades++;
				return self.upgrade(req, { data: { intake: {}, tab } })
					? undefined
					: new Response("no", { status: 400 });
			},
			websocket: {
				message(ws, raw) {
					let frame = JSON.parse(String(raw)) as { id: string };
					void inTurn(ws.data.intake, String(raw).length, async () => {
						// While the document opens, nothing is let in.
						await open.promise;
						return true;
					}, async () => {
						ws.send(JSON.stringify({ kind: "plan:ack", id: frame.id }));
					}).then(taken => {
						if (taken || ws.data.closed) return;
						ws.data.closed = true;
						overflowed.add(ws.data.tab);
						closes.push(4429);
						ws.close(4429, "frames too fast");
					});
				},
			},
		});
		servers.push(server);

		// An older page: each time its connection is up, it sends its whole backlog again, a frame an update.
		globalThis.location = {
			href: `http://127.0.0.1:${server.port}/`,
			protocol: "http:",
		} as Location;
		let seen: Status[] = [];
		let reloads = 0;
		let acked = new Set<string>();
		let wire: Wire = new Wire({
			channelId: "019c1234-1234-4123-8123-123456789abc",
			onAuthenticationRequired: () => reloads++,
			onStatus: status => {
				seen.push(status);
				if (status !== "connected") return;
				for (let i = 0; i < 300; i++) wire.send("plan:update", { id: `u${i}` });
			},
		});
		wires.push(wire);
		wire.on<{ id: string }>("plan:ack", frame => acked.add(frame.id));

		await until(() => closes.length === 1, "the 4429 close");
		let closedAt = performance.now();
		// Another member opens the document meanwhile.
		setTimeout(() => open.resolve(), 1_000);
		await until(() => acked.size === 300, "every edit acknowledged");

		expect(closes).toEqual([4429]);
		// The backlog went again once, after the 3 s, not on every try meanwhile: each try was turned away first, and the
		// tries came further apart (a page tries once more within its first 1.2 s, then waits twice as long each time).
		expect(upgrades).toBe(2);
		expect(turnedAway.length).toBeGreaterThan(0);
		expect(turnedAway.filter(at => at - closedAt < 3_000).length).toBeLessThanOrEqual(5);
		// Never told to reload, never refused for good: it kept its edits until they landed.
		expect(reloads).toBe(0);
		expect(seen).not.toContain("denied");
	},
	30_000,
);
