import { describe, expect, it, spyOn } from "bun:test";

import { NAMES_AS_WRITTEN } from "../agent/identity";
import { historySummaryAgent } from "../harness/agents";
import { JobExecutionError } from "./registry";
import * as Worker from "./worker-session";

import {
	summaryLine,
	summaryPrompt,
	versionChange,
	versionSummaryDefinition,
	versionSummaryKey,
} from "./version-summary";

import type { JobExecution } from "./registry";
import type { VersionChange, VersionSummaryInput } from "./version-summary";
import type { BackgroundJob, StoredDocumentVersion } from "../storage/model";

function stored(id: string, source: string, sourceHash: string): StoredDocumentVersion {
	let at = new Date(2026, 9, 14);
	return {
		id,
		channelId: "doc",
		authors: [],
		revision: 1,
		source,
		sourceHash,
		startedAt: at,
		updatedAt: at,
	};
}

function execution(input: VersionSummaryInput): JobExecution<VersionSummaryInput> {
	return {
		job: { id: "job", channelId: "doc", input } as unknown as BackgroundJob,
		input,
		credential: { kind: "none" },
		signal: new AbortController().signal,
		deadline: new Date(Date.now() + 60_000),
		progress: async () => {},
	};
}

describe("history summaries", () => {
	it("describes a session by the blocks it removed and added", () => {
		let before = "# Plan\n\n## Goals\n\nShip it.\n\n## Risks\n\nNone.\n";
		let after = "# Plan\n\n## Goals\n\nShip it carefully.\n\n## Risks\n\nNone.\n";
		expect(versionChange("b", after, before)).toEqual({
			id: "b",
			removed: ["Ship it."],
			added: ["Ship it carefully."],
			created: false,
		});
		expect(versionChange("a", before, undefined)).toMatchObject({ created: true, removed: [] });
	});

	it("keeps summaries to one short line", () => {
		expect(summaryLine("  Rewrote\nVisibility levels. ")).toBe("Rewrote Visibility levels");
		expect(() => summaryLine("")).toThrow();
		expect(() => summaryLine("x".repeat(121))).toThrow();
	});

	it("trims twenty large sessions until they fit one prompt", () => {
		let paragraph = (n: number) => `${"Word ".repeat(300)}${n}`;
		let changes = Array.from({ length: 20 }, (_, n) =>
			versionChange(
				`v${n}`,
				[1, 2, 3].map(i => paragraph(n * 10 + i)).join("\n\n"),
				[4, 5, 6].map(i => paragraph(n * 10 + i)).join("\n\n"),
			));
		let prompt = summaryPrompt(changes);
		expect(Buffer.byteLength(prompt)).toBeLessThanOrEqual(48 * 1024);
		expect(JSON.parse(prompt).sessions).toHaveLength(20);
	});

	it("keys a request by its sessions and their sources", () => {
		let one = versionSummaryKey([{ id: "a", sourceHash: "h1" }]);
		expect(versionSummaryKey([{ id: "a", sourceHash: "h1" }])).toBe(one);
		expect(versionSummaryKey([{ id: "a", sourceHash: "h2" }])).not.toBe(one);
	});

	it("summarises current sessions in one turn and stores only those still current", async () => {
		let versions = new Map([
			["b", stored("b", "# Plan\n\nNew text.\n", "hb")],
			["a", stored("a", "# Plan\n\nOld text.\n", "ha")],
		]);
		let asked: VersionChange[][] = [];
		let saved: { id: string; sourceHash: string; summary: string }[] = [];
		let definition = versionSummaryDefinition({
			config: { agent: true, historyModel: "small" },
			versions: {
				get: async (_channel, id) => versions.get(id),
				previous: async (_channel, id) => id === "b" ? versions.get("a") : undefined,
				summarize: async input => {
					saved.push({ id: input.id, sourceHash: input.sourceHash, summary: input.summary });
					return true;
				},
			},
			engine: async (_execution, changes) => {
				asked.push(changes);
				return {
					model: "small",
					summaries: [
						{ id: "b", summary: "Rewrote the opening." },
						{ id: "stranger", summary: "Ignored" },
					],
				};
			},
		});

		let artifact = await definition.execute(execution({
			generatorVersion: 1,
			versions: [{ id: "b", sourceHash: "hb" }, { id: "a", sourceHash: "moved-on" }],
		}));
		expect(asked).toHaveLength(1);
		expect(asked[0]!.map(change => change.id)).toEqual(["b"]);
		expect(artifact.summaries).toEqual([
			{ id: "b", sourceHash: "hb", summary: "Rewrote the opening" },
		]);

		let committed = false;
		await definition.publish!({
			job: { channelId: "doc" } as BackgroundJob,
			artifact,
			commit: async () => {
				committed = true;
			},
		});
		expect(committed).toBe(true);
		expect(saved).toEqual([{ id: "b", sourceHash: "hb", summary: "Rewrote the opening" }]);
	});

	it("tells the summary writer to keep a handle as written and the agent as chopin", async () => {
		let opening = spyOn(Worker, "openWorkerSession").mockResolvedValue({
			session: {} as never,
			close: async () => {},
		});
		let instructions: unknown;
		let generating = spyOn(historySummaryAgent, "generate").mockImplementation(async call => {
			instructions = call.options?.instructions;
			return { output: { summaries: [{ id: "b", summary: "Rewrote the opening" }] } } as never;
		});
		try {
			let versions = new Map([["b", stored("b", "# Plan\n\nNew text.\n", "hb")]]);
			let definition = versionSummaryDefinition({
				config: { agent: true, historyModel: "small" },
				versions: {
					get: async (_channel, id) => versions.get(id),
					previous: async () => undefined,
					summarize: async () => true,
				},
			});
			await definition.execute({
				...execution({ generatorVersion: 1, versions: [{ id: "b", sourceHash: "hb" }] }),
				credential: { kind: "active-planner", token: "fixture-only", authorize: async () => true },
			} as JobExecution<VersionSummaryInput>);
			expect(instructions).toContain(NAMES_AS_WRITTEN);
		} finally {
			generating.mockRestore();
			opening.mockRestore();
		}
	});

	it("asks for the model its payer's own accounts run, never the operator's they lack, and opens nothing where their models can't be listed", async () => {
		let opening = spyOn(Worker, "openWorkerSession").mockResolvedValue({
			session: {} as never,
			close: async () => {},
		});
		let models: unknown[] = [];
		let generating = spyOn(historySummaryAgent, "generate").mockImplementation(async call => {
			models.push(call.options?.model);
			return { output: { summaries: [{ id: "b", summary: "Rewrote the opening" }] } } as never;
		});
		try {
			let versions = new Map([["b", stored("b", "# Plan\n\nNew text.\n", "hb")]]);
			let definition = versionSummaryDefinition({
				config: { agent: true, historyModel: "github-copilot/claude-opus-5.5" },
				versions: {
					get: async (_channel, id) => versions.get(id),
					previous: async () => undefined,
					summarize: async () => true,
				},
			});
			let run = (model: (configured: string) => string, deadline = new Date(Date.now() + 60_000)) =>
				definition.execute({
					...execution({ generatorVersion: 1, versions: [{ id: "b", sourceHash: "hb" }] }),
					deadline,
					credential: {
						kind: "active-planner",
						token: "fixture-only",
						authorize: async () => true,
						model,
					},
				} as JobExecution<VersionSummaryInput>);
			let artifact = await run(configured =>
				configured === "github-copilot/claude-opus-5.5" ? "github-copilot/gpt-6.1-sol" : configured
			);
			expect(models).toEqual(["github-copilot/gpt-6.1-sol"]);
			expect(artifact.model).toBe("github-copilot/gpt-6.1-sol");
			opening.mockClear();
			// Nor anything that rejects once its deadline passes, with nobody left to hear it.
			let unheard: unknown[] = [];
			let hear = (reason: unknown) => unheard.push(reason);
			process.on("unhandledRejection", hear);
			try {
				let unread = await run(() => {
					throw new JobExecutionError("models-unread");
				}, new Date(Date.now() + 10)).then(() => undefined, error => error);
				expect(unread).toMatchObject({ progressReason: "models-unread" });
				expect(opening).not.toHaveBeenCalled();
				expect(models).toHaveLength(1);
				await Bun.sleep(100);
				expect(unheard).toEqual([]);
			} finally {
				process.off("unhandledRejection", hear);
			}
		} finally {
			generating.mockRestore();
			opening.mockRestore();
		}
	});
});
