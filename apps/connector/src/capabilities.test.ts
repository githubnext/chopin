import { expect, test } from "bun:test";
import { checkCapabilities, machineCapabilities, ownCapabilities } from "./capabilities";

test("a machine names its own OS and architecture, and each capability given once", () => {
	expect(ownCapabilities("linux", "x64")).toEqual(["os:linux", "arch:x64"]);
	expect(ownCapabilities("win32", "arm64")).toEqual(["os:windows", "arch:arm64"]);
	expect(machineCapabilities(["tool:verus", "tool:lean", "tool:verus"], "linux", "x64")).toEqual([
		"os:linux",
		"arch:x64",
		"tool:verus",
		"tool:lean",
	]);
});

test("--capability takes only labels, never the OS or architecture, and at most 64 in all", () => {
	expect(checkCapabilities(["tool:verus", "gpu:a100-80gb", "toolchain:rust_1.90"])).toHaveLength(3);
	for (let label of ["verus", "Tool:verus", "tool:", ":verus", "tool:ver us", "tool:verus,x"]) {
		expect(() => checkCapabilities([label]), label).toThrow(
			"--capability takes a label like tool:verus",
		);
	}
	expect(() => checkCapabilities(["os:windows"])).toThrow("chopin names this machine's OS");
	expect(() => checkCapabilities(["arch:arm64"])).toThrow("chopin names this machine's OS");
	let many = Array.from({ length: 63 }, (_, index) => `tool:t${index}`);
	expect(() => checkCapabilities(many)).toThrow("at most 64 capabilities");
	expect(checkCapabilities(many.slice(0, 62))).toHaveLength(62);
});

// GitHub's Windows runners are x64: what a Windows chopin there says of itself, by default.
test.skipIf(process.platform !== "win32")(
	"a Windows chopin names itself os:windows and its architecture as Windows runs it",
	() => {
		expect(ownCapabilities()).toEqual(["os:windows", `arch:${process.arch}`]);
		expect(process.arch).toBe("x64");
	},
);
