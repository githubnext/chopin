import { expect, test } from "bun:test";

import {
	errPkt,
	flushPkt,
	MAX_PKT_DATA,
	type Pkt,
	pktLength,
	pktLine,
	pktLineCheck,
	sideband,
} from "./pkt-line";
import { namesRepository, parseGitPath } from "./paths";

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const encode = (s: string) => new TextEncoder().encode(s);

async function through(
	chunks: (string | Uint8Array)[],
	options: { holdFirst?: boolean } = {},
): Promise<{ out: string; pkts: Pkt[] }> {
	let pkts: Pkt[] = [];
	let source = new ReadableStream<Uint8Array>({
		start(controller) {
			for (let chunk of chunks) {
				controller.enqueue(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
			}
			controller.close();
		},
	});
	let out = await new Response(source.pipeThrough(pktLineCheck(pkt => pkts.push(pkt), options)))
		.text();
	return { out, pkts };
}

test("pkt-line lengths are four hex digits, never 3 nor past 65520", () => {
	expect(pktLength(encode("0000"))).toBe(0);
	expect(pktLength(encode("0001"))).toBe(1);
	expect(pktLength(encode("000a"))).toBe(10);
	expect(pktLength(encode("000A"))).toBe(10);
	expect(pktLength(encode("fff0"))).toBe(65520);
	for (let bad of ["0003", "fff1", "ffff", "00 9", "0x10", "-001", "g000"]) {
		expect(() => pktLength(encode(bad))).toThrow();
	}
});

test("a body passes through unchanged as whole packets, whatever its chunks", async () => {
	let body = "000fhello world0000000100040009done\n";
	let one = await through([body]);
	let split = await through(body.split(""));
	for (let { out, pkts } of [one, split]) {
		expect(out).toBe(body);
		expect(pkts.map(pkt => pkt.kind === "data" ? `data:${text(pkt.data)}` : pkt.kind)).toEqual([
			"data:hello world",
			"flush",
			"delim",
			"data:",
			"data:done\n",
		]);
	}
});

test("a body that ends inside a packet, or has a bad length, is an error", async () => {
	await expect(through(["000ahel"])).rejects.toThrow("ends inside a pkt-line");
	await expect(through(["00"])).rejects.toThrow("ends inside a pkt-line");
	await expect(through(["0003"])).rejects.toThrow();
	await expect(through(["zzzz"])).rejects.toThrow();
});

test("holding the first packet lets none of it through when it is refused, and refuses an empty body", async () => {
	let passed = "";
	let source = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode("0012command=nope"));
			controller.enqueue(new TextEncoder().encode("\n0000"));
			controller.close();
		},
	});
	let reader = source.pipeThrough(pktLineCheck(() => {
		throw new Error("refused");
	}, { holdFirst: true })).getReader();
	await expect((async () => {
		for (;;) {
			let { done, value } = await reader.read();
			if (done || !value) break;
			passed += text(value);
		}
	})()).rejects.toThrow("refused");
	expect(passed).toBe("");
	await expect(through([], { holdFirst: true })).rejects.toThrow("holds no pkt-line");
});

test("packets are encoded as git reads them", () => {
	expect(text(pktLine("hello"))).toBe("0009hello");
	expect(text(flushPkt)).toBe("0000");
	expect(text(errPkt("no"))).toBe("000bERR no\n");
	expect([...sideband(2, "hi")]).toEqual([...new TextEncoder().encode("0007"), 2, 104, 105]);
	expect(() => pktLine(new Uint8Array(MAX_PKT_DATA + 1))).toThrow();
	expect(pktLine(new Uint8Array(MAX_PKT_DATA)).length).toBe(65520);
});

test("a repository path is /git/<owner>/<repo>, with nothing, .git or / at its end", () => {
	expect(parseGitPath("/git/octo-org/score/info/refs")).toEqual({
		owner: "octo-org",
		name: "score",
		endpoint: "info/refs",
	});
	expect(parseGitPath("/git/octo-org/score.git/git-upload-pack")?.name).toBe("score");
	expect(parseGitPath("/git/octo-org/score.js/git-upload-pack")?.name).toBe("score.js");
	expect(parseGitPath("/git/octo-org/score.git/info/lfs/objects/batch")?.endpoint).toBe(
		"info/lfs/objects/batch",
	);
	for (
		let bad of [
			"/git/octo-org/score",
			"/git/octo-org/score/",
			"/git/octo-org//info/refs",
			"/git/octo-org/score//info/refs",
			"/git/octo-org/score/info/refs/",
			"/git/octo-org/score/objects/pack/x.pack",
			"/git/octo-org/score/HEAD",
			"/git/octo-org/%73core/info/refs",
			"/git/octo-org/../info/refs",
			"/git/-octo/score/info/refs",
			"/git/octo-org/./info/refs",
			"/git/octo-org/.git/info/refs",
			"/repos/octo-org/score/info/refs",
		]
	) expect(parseGitPath(bad)).toBeUndefined();
});

test("a path names a repository as GitHub compares names, and a neighbour never matches", () => {
	expect(namesRepository({ owner: "Octo-Org", name: "Score" }, "octo-org/score")).toBe(true);
	expect(namesRepository({ owner: "octo-org", name: "score-tools" }, "octo-org/score")).toBe(false);
	expect(namesRepository({ owner: "octo-org", name: "score" }, "octo-org/score-tools")).toBe(false);
	expect(namesRepository({ owner: "octo", name: "org-score" }, "octo-org/score")).toBe(false);
});
