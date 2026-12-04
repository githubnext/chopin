import { afterEach, expect, test } from "bun:test";
import { experimentRequest } from "./api";

let original = globalThis.fetch;
afterEach(() => {
	globalThis.fetch = original;
});

function answer(status: number, value: unknown) {
	globalThis.fetch = (async () => Response.json(value, { status })) as unknown as typeof fetch;
}

test("a refused Run says the server's sentence about the machines that could take it", async () => {
	let incapable =
		"No machine has tool:verus. Remove what this document doesn't need from its needs, or ask an "
		+ "operator for a machine that has it.";
	answer(409, { error: "no-capable-machine", message: incapable });
	await expect(experimentRequest("/run", {})).rejects.toThrow(incapable);
	let source =
		"The plan's commit 1a2b3c4 on plan isn't in octo-org/score on GitHub. Push it, or rebuild the plan.";
	answer(409, { error: "plan-source-unavailable", message: source });
	await expect(experimentRequest("/run", {})).rejects.toThrow(source);
	let unread = "Can't read the machines right now. Try again.";
	answer(503, { error: "machine-store-unavailable", message: unread });
	await expect(experimentRequest("/run", {})).rejects.toThrow(unread);
	// Other refusals keep their code, which the card turns into copy.
	answer(409, { error: "workspace-busy" });
	await expect(experimentRequest("/run", {})).rejects.toThrow("workspace-busy");
});
