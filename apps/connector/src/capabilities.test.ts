import { expect, test } from "bun:test";
import {
	checkCapabilities,
	checkPoolSize,
	machineCapabilities,
	ownCapabilities,
	poolSize,
} from "./capabilities";

test("a machine names its own OS and architecture, and each capability given once", () => {
	expect(ownCapabilities("linux", "x64")).toEqual(["os:linux", "arch:x64"]);
	expect(ownCapabilities("win32", "arm64")).toEqual(["os:windows", "arch:arm64"]);
	expect(machineCapabilities(["tool:cuda", "tool:docker", "tool:cuda"], "linux", "x64")).toEqual([
		"os:linux",
		"arch:x64",
		"tool:cuda",
		"tool:docker",
	]);
});

test("--capability takes only labels, never the OS or architecture, and at most 64 in all", () => {
	expect(checkCapabilities(["tool:cuda", "gpu:a100-80gb", "toolchain:rust_1.90"])).toHaveLength(3);
	for (let label of ["cuda", "Tool:cuda", "tool:", ":cuda", "tool:cu da", "tool:cuda,x"]) {
		expect(() => checkCapabilities([label]), label).toThrow(
			"--capability takes a label like tool:cuda",
		);
	}
	expect(() => checkCapabilities(["os:windows"])).toThrow("chopin names this machine's OS");
	expect(() => checkCapabilities(["arch:arm64"])).toThrow("chopin names this machine's OS");
	let many = Array.from({ length: 63 }, (_, index) => `tool:t${index}`);
	expect(() => checkCapabilities(many)).toThrow("at most 64 capabilities");
	expect(checkCapabilities(many.slice(0, 62))).toHaveLength(62);
});

test("a pool machine names exactly one size it was made for", () => {
	expect(checkPoolSize(["size:8", "tool:cuda"])).toEqual(["size:8", "tool:cuda"]);
	expect(() => checkPoolSize(["tool:cuda"])).toThrow("it was given none");
	expect(() => checkPoolSize(["size:8", "size:16"])).toThrow("it was given size:8, size:16");
	for (let label of ["size:0", "size:08", "size:big"]) {
		expect(() => checkPoolSize([label]), label).toThrow(`it was given ${label}`);
	}
	// The cores it names, only where it names exactly one well-formed size.
	expect(poolSize(["os:linux", "size:8"])).toBe(8);
	for (let given of [["os:linux"], ["size:8", "size:16"], ["size:08"], ["size:0"]]) {
		expect(poolSize(given), given.join(",")).toBeUndefined();
	}
});

// GitHub's Windows runners are x64: what a Windows chopin there says of itself, by default.
test.skipIf(process.platform !== "win32")(
	"a Windows chopin names itself os:windows and its architecture as Windows runs it",
	() => {
		expect(ownCapabilities()).toEqual(["os:windows", `arch:${process.arch}`]);
		expect(process.arch).toBe("x64");
	},
);
