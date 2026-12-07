import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { guestLauncher } from "./guest-launcher";
import { LANE_PREAMBLE, MOST_LANES, serveLanes } from "./guest-lanes";

let cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (let cleanup of cleanups.toReversed()) await cleanup();
	cleanups = [];
});

/**
 * A stand-in for the guest's bridge: it takes each lane the launcher opens and keeps what it sends;
 * `refuse` closes the next lanes as they open, as a bridge does with a client it refuses.
 */
async function bridge() {
	let folder = mkdtempSync(join(tmpdir(), "chopin-lanes-"));
	let path = join(folder, "bridge.sock");
	let lanes: Array<{ socket: Socket; heard: () => string }> = [];
	let refuse = 0;
	let server: Server = createServer(socket => {
		socket.on("error", () => {});
		if (refuse > 0) {
			refuse--;
			socket.destroy();
			return;
		}
		let chunks: Buffer[] = [];
		socket.on("data", (chunk: Buffer) => chunks.push(chunk));
		lanes.push({ socket, heard: () => Buffer.concat(chunks).toString() });
	});
	await new Promise<void>(resolve => server.listen(path, resolve));
	cleanups.push(() => {
		for (let lane of lanes) lane.socket.destroy();
		return new Promise(resolve => server.close(() => resolve(undefined)));
	}, () => rmSync(folder, { recursive: true, force: true }));
	let open = () =>
		new Promise<Socket>((resolve, reject) => {
			let socket = connect(path);
			socket.once("connect", () => resolve(socket)).once("error", reject);
		});
	return { open, lanes, refuse: (count: number) => (refuse = count) };
}

/** A Linux launcher with its credentials and accepted ids in folders of its own. */
function launcher() {
	let root = mkdtempSync("/dev/shm/chopin-lanes-");
	let accepted = mkdtempSync(join(tmpdir(), "chopin-lanes-accepted-"));
	cleanups.push(
		() => rmSync(root, { recursive: true, force: true }),
		() => rmSync(accepted, { recursive: true, force: true }),
	);
	return guestLauncher({ root, accepted });
}

const settle = (ms = 50) => new Promise(resolve => setTimeout(resolve, ms));

async function until(what: () => boolean, ms = 2_000) {
	for (let deadline = Date.now() + ms; !what(); await settle(10)) {
		if (Date.now() > deadline) throw new Error("timed out");
	}
}

/** The first line `socket` sends from now on. */
function line(socket: Socket) {
	return new Promise<string>(resolve => {
		let got = "";
		let take = (chunk: Buffer) => {
			got += chunk.toString();
			if (!got.includes("\n")) return;
			socket.off("data", take);
			resolve(got.slice(0, got.indexOf("\n")));
		};
		socket.on("data", take);
	});
}

describe.skipIf(process.platform === "win32")("the launcher's lanes to the bridge", () => {
	test("two lanes wait, saying only which protocol they speak; a host's connection on one is served there, and another opens in its place, up to four", async () => {
		let { open, lanes } = await bridge();
		let served = serveLanes({ open, serve: launcher().serve });
		cleanups.push(() => served.close());
		await until(() => lanes.length === 2);
		await settle();
		expect(lanes.map(lane => lane.heard())).toEqual([LANE_PREAMBLE, LANE_PREAMBLE]);
		// The bridge pairs a host's connection with the first lane: its bytes are the host's.
		let reply = line(lanes[0]!.socket);
		lanes[0]!.socket.write(`${JSON.stringify({ id: 1, op: "hello", version: 1 })}\n`);
		expect(JSON.parse(await reply)).toMatchObject({ id: 1, ok: true, version: 1 });
		await until(() => lanes.length === 3);
		expect(served.counts()).toEqual({ idle: 2, paired: 1 });
		for (let lane of lanes.slice(1, 3)) {
			lane.socket.write(`${JSON.stringify({ id: 2, op: "list" })}\n`);
		}
		await until(() => served.counts().paired === 3);
		await settle();
		expect(lanes.length).toBe(MOST_LANES);
		expect(served.counts()).toEqual({ idle: 1, paired: 3 });
		// A host's connection ending ends its lane, and a lane opens in its place.
		lanes[0]!.socket.end();
		await until(() => lanes.length === 5);
		expect(served.counts()).toEqual({ idle: 2, paired: 2 });
	});

	test("lanes the bridge refuses are opened again, later each time, and nothing is lost meanwhile", async () => {
		let { open, lanes, refuse } = await bridge();
		refuse(4);
		let said: string[] = [];
		let served = serveLanes({
			open,
			serve: launcher().serve,
			log: line => said.push(line),
			retryMs: 20,
		});
		cleanups.push(() => served.close());
		await until(() => lanes.length === 2);
		expect(said.filter(line => line.includes("ended before it carried")).length)
			.toBeGreaterThanOrEqual(
				2,
			);
		expect(said.some(line => line.includes("trying again in 40 ms"))).toBe(true);
		// The lane's preamble is read first, so the line that follows is the reply.
		await until(() => lanes[0]!.heard() === LANE_PREAMBLE);
		let reply = line(lanes[0]!.socket);
		lanes[0]!.socket.write(`${JSON.stringify({ id: 1, op: "hello", version: 1 })}\n`);
		expect(JSON.parse(await reply)).toMatchObject({ id: 1, ok: true });
	});

	test("a lane that can't be opened is tried again, and closing stops new ones", async () => {
		let { open, lanes } = await bridge();
		let failing = 3;
		let said: string[] = [];
		let served = serveLanes({
			open: () => failing-- > 0 ? Promise.reject(new Error("its server isn't the bridge")) : open(),
			serve: launcher().serve,
			log: line => said.push(line),
			retryMs: 10,
		});
		await until(() => lanes.length === 2);
		expect(said[0]).toContain("its server isn't the bridge");
		served.close();
		lanes[0]!.socket.write(`${JSON.stringify({ id: 1, op: "list" })}\n`);
		await settle(100);
		expect(lanes.length).toBe(2);
	});
});
