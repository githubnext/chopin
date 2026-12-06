import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readConfig, updateConfig } from "./config";

let scratch = mkdtempSync(join(tmpdir(), "chopin-config-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

test("changes to config.json made at once all stay: each applies to what the one before it wrote", async () => {
	let directory = join(scratch, "at-once");
	// As a connect saves its settings while its agent check keeps the agent it heard.
	await Promise.all([
		updateConfig(directory, value => {
			value.connect = { server: "https://chopin.example", command: ["agent"], plannerCommand: [] };
		}),
		updateConfig(directory, value => {
			value.agents = { ...value.agents, agent: { name: "Agent", version: "1.0.0" } };
		}),
		updateConfig(directory, value => {
			value.agents = { ...value.agents, planner: { name: "Planner" } };
		}),
	]);
	expect(await readConfig(directory)).toEqual({
		connect: { server: "https://chopin.example", command: ["agent"], plannerCommand: [] },
		agents: { agent: { name: "Agent", version: "1.0.0" }, planner: { name: "Planner" } },
	});
});

test("a change to config.json that fails stops none made after it, and its caller hears why", async () => {
	let directory = join(scratch, "after-a-failure");
	let [failed, kept] = await Promise.allSettled([
		updateConfig(directory, () => {
			throw new Error("refused");
		}),
		updateConfig(directory, value => {
			value.agents = { agent: { name: "Agent" } };
		}),
	]);
	expect(failed).toMatchObject({ status: "rejected", reason: new Error("refused") });
	expect(kept.status).toBe("fulfilled");
	expect(await readConfig(directory)).toEqual({ agents: { agent: { name: "Agent" } } });
});
