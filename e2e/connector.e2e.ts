/**
 * The connector on a pool machine: an operator pairs it with a one-time key, and the work of a person
 * with no machine reaches it through the pool's line, on a pool of the worker's own (see `pool.ts`).
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { content, expect } from "./room";
import { connectAi, poolMachine, poolTest as test } from "./pool";
import { ROOT } from "./servers";

const AGENT = ["bun", join(ROOT, "apps/connector/src/testing/fake-agent.ts")];

/** Each test's own person, with no machine of their own. */
function person() {
	return `ana-${crypto.randomUUID().slice(0, 8)}`;
}

test("a pool machine executes an ACP turn and publishes through its run's MCP bridge", async ({ baseURL, join: enter, pool, seed }) => {
	await seed("# Local investigation\n\nInspect startup evidence.\n");
	// The agent starts on the host here (see `chopin-on-host.ts`), and starts the run's bridge as its
	// sandbox would, from the connector's source.
	let machine = await poolMachine(pool, { agent: AGENT });
	try {
		let page = await enter(person());
		await connectAi(page, baseURL!);
		await content(page).click();
		await page.keyboard.press("ControlOrMeta+End");
		await page.keyboard.press("Enter");
		await page.keyboard.type("/investigate");
		await page.getByRole("listbox", { name: "Insert block" })
			.getByRole("option", { name: "Investigate", exact: true })
			.click();
		await page.getByRole("textbox", { name: "Investigation brief", exact: true }).fill(
			"Produce the captured startup fixture",
		);
		await page.getByRole("button", { name: "Propose investigation", exact: true }).click();
		await page.getByRole("article", { name: "Investigation", exact: true })
			.getByRole("button", { name: "Run", exact: true })
			.click();
		// The published result opens as a child document; repeated runs number its title.
		await expect(page.getByRole("button", { name: /^Open Startup comparison/ }))
			.toBeVisible({ timeout: 30_000 });
		// The pool machine's log names the run, never its brief: whose work it is stays off the host.
		expect(machine.output()).toMatch(/› Investigating [\da-f-]{36}\n/);
		expect(machine.output()).not.toContain("Produce the captured startup fixture");
		await machine.revoke();
	} finally {
		await machine.remove();
	}
});

test("a pool machine reconnects without its key, until the operator revokes it", async ({ baseURL, pool }) => {
	let machine = await poolMachine(pool, { agent: AGENT });
	try {
		await machine.stop();
		// Its key paired it once: it reconnects on the token it kept, and pairs with nothing.
		await machine.start();
		expect(machine.output()).not.toContain("?pairing=");
		let id = await machine.machineId();
		let listed = async () =>
			(await (await pool.operator.request.get(`${baseURL!}/api/pool/machines`)).json() as Array<
				{ id: string; connected: boolean; sandbox: { engine: string } | null }
			>).find(value => value.id === id);
		await expect.poll(async () => (await listed())?.connected).toBe(true);
		expect((await listed())?.sandbox?.engine).toBe("mxc");

		// The operator revokes it: its connector stops, saying so, and forgets the refused token.
		await machine.revoke();
		expect(await machine.exited()).toBe(1);
		expect(machine.output()).toContain(
			"Chopin no longer accepts this machine, so it stays stopped.",
		);
		expect(JSON.parse(await readFile(join(machine.state, "machine.json"), "utf8"))).toEqual({
			servers: {},
		});
		expect(await listed()).toBeUndefined();
		for (let secret of machine.output().match(/chopin_m_[\w-]+/g) ?? []) {
			throw new Error(`The connector printed its machine token: ${secret.slice(0, 12)}…`);
		}
	} finally {
		await machine.remove();
	}
});
