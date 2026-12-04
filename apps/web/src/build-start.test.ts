import { expect, test } from "bun:test";
import { implementationResponse } from "./build-start";

function refused(error: string, status: number, message?: string) {
	return implementationResponse(
		new Response(JSON.stringify({ error, ...(message ? { message } : {}) }), { status }),
	);
}

test("a refused Build says the server's sentence where it has one", async () => {
	let needs = "No machine has tool:verus, which this document needs.";
	await expect(refused("no-capable-machine", 409, needs)).rejects.toThrow(needs);
	let plan =
		"The plan's commit ddddddd on plans/x isn't in o/r on GitHub. Push it, or rebuild the plan.";
	await expect(refused("plan-source-unavailable", 409, plan)).rejects.toThrow(plan);
	// Other refusals keep their code, which the Build plan button turns into copy.
	await expect(refused("no-workspace", 409)).rejects.toThrow("no-workspace");
});
