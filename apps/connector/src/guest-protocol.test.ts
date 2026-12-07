import { expect, test } from "bun:test";
import {
	BadRequest,
	GuestProtocolError,
	MAX_FILE,
	parseFromGuest,
	parseRequest,
	windowsWorkPath,
} from "./guest-protocol";

/** A `put` of `bytes` bytes as the host sends it. */
function put(bytes: number) {
	let data = Buffer.alloc(bytes, 7).toString("base64");
	return Buffer.from(
		JSON.stringify({ id: 1, op: "put", launch: "launch-1", name: "planner", data }),
	);
}

test("a put carries at most MAX_FILE bytes, counted as they decode, whatever the base64's padding", () => {
	expect(parseRequest(put(MAX_FILE))).toMatchObject({ op: "put", name: "planner" });
	for (let over of [MAX_FILE + 1, MAX_FILE + 2, MAX_FILE + 3]) {
		expect(() => parseRequest(put(over)), String(over)).toThrow(BadRequest);
	}
});

/** A launcher's answer to `hello` with `boot` as its boot id. */
function hello(boot: unknown) {
	return Buffer.from(JSON.stringify({ id: 1, ok: true, version: 1, boot, reseeds: false }));
}

test("a hello without a boot id is refused, so the host never takes a missing one for a boot it knows", () => {
	expect(parseFromGuest(hello("4f1c"))).toMatchObject({ ok: true, boot: "4f1c" });
	for (let boot of ["", undefined, 7, "b".repeat(65)]) {
		expect(() => parseFromGuest(hello(boot)), String(boot)).toThrow(GuestProtocolError);
	}
});

/** A `start` of `/bin/true` in `cwd`, as the host sends it, with `extra` fields. */
function start(cwd: string, extra: Record<string, unknown> = {}) {
	return Buffer.from(
		JSON.stringify({
			id: 1,
			op: "start",
			launch: "l-1",
			argv: ["/bin/true"],
			env: {},
			cwd,
			...extra,
		}),
	);
}

test("a Linux guest starts a launch only in an absolute path, and a Windows guest only in a folder on a drive that names exactly that folder", () => {
	expect(parseRequest(start("/work/repo"))).toMatchObject({ cwd: "/work/repo" });
	expect(() => parseRequest(start("work/repo")), "relative").toThrow(BadRequest);
	expect(() => parseRequest(start("C:\\chopin-work")), "a Windows path on Linux").toThrow(
		BadRequest,
	);
	for (let cwd of ["C:\\chopin-work", "c:\\chopin-work\\repo", "D:\\", "C:\\chopin-work\\a.b\\c"]) {
		expect(parseRequest(start(cwd), windowsWorkPath), cwd).toMatchObject({ cwd });
	}
	let refused = [
		"/work/repo",
		"chopin-work",
		"C:chopin-work",
		"C:/chopin-work",
		"\\\\server\\share\\repo",
		"\\\\?\\C:\\chopin-work",
		"\\\\.\\pipe\\chopin",
		"C:\\chopin-work\\..\\Windows",
		"C:\\chopin-work/../Windows",
		"C:\\chopin-work\\repo:stream",
		"C:\\chopin-work\\repo.",
		"C:\\chopin-work\\repo \\x",
		"C:\\chopin-work\\.\\repo",
	];
	for (let cwd of refused) {
		expect(() => parseRequest(start(cwd), windowsWorkPath), cwd).toThrow(BadRequest);
	}
});

test("a start's proxy is an IP address and a port, or absent", () => {
	expect(parseRequest(start("/w", { proxy: { host: "10.0.2.2", port: 3128 } }))).toMatchObject({
		proxy: { host: "10.0.2.2", port: 3128 },
	});
	expect(parseRequest(start("/w"))).not.toHaveProperty("proxy");
	for (
		let proxy of [
			null,
			"10.0.2.2:3128",
			{ host: "proxy.example", port: 3128 },
			{ host: "10.0.2.2", port: 0 },
			{ host: "10.0.2.2", port: 65_536 },
			{ host: "10.0.2.2", port: "3128" },
		]
	) {
		expect(() => parseRequest(start("/w", { proxy })), JSON.stringify(proxy)).toThrow(BadRequest);
	}
});
