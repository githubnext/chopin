import { describe, expect, test } from "bun:test";

import { grantsModel, launchStep } from "./payer";

describe("launchStep", () => {
	test("runs no model for a turn nobody caused, whatever the session holds", () => {
		expect(launchStep({ person: "U_ana", launch: "L1", replaced: ["R1"] }, undefined)).toEqual({
			kind: "refuse",
		});
		expect(launchStep({ person: undefined, launch: undefined, replaced: [] }, undefined)).toEqual({
			kind: "refuse",
		});
	});

	test("keeps the launch it holds for a turn of the person it is for", () => {
		expect(launchStep({ person: "U_ana", launch: "L1", replaced: ["R1"] }, "U_ana")).toEqual({
			kind: "keep",
		});
	});

	test("switches for another person's turn, ending the launch it held and every one in its grace", () => {
		expect(launchStep({ person: "U_ana", launch: "L1", replaced: ["R1", "R2"] }, "U_bo"))
			.toEqual({ kind: "switch", end: ["L1", "R1", "R2"] });
	});

	test("prepares a launch for a session that holds none, even for the person it was last for", () => {
		expect(launchStep({ person: "U_ana", launch: undefined, replaced: [] }, "U_ana")).toEqual({
			kind: "switch",
			end: [],
		});
		expect(launchStep({ person: undefined, launch: undefined, replaced: ["R1"] }, "U_bo"))
			.toEqual({ kind: "switch", end: ["R1"] });
	});

	test("never keeps a launch whose person it doesn't know", () => {
		expect(launchStep({ person: undefined, launch: "L1", replaced: [] }, "U_ana")).toEqual({
			kind: "switch",
			end: ["L1"],
		});
	});
});

describe("grantsModel", () => {
	test("runs a model of a provider the launch holds, a subscription's included", () => {
		expect(grantsModel(["github-copilot"], "github-copilot/claude-opus-5.5")).toBe(true);
		expect(grantsModel(["claude"], "anthropic/claude-opus-5.5")).toBe(true);
		expect(grantsModel(["openai"], "openai-api/gpt-6.1")).toBe(true);
	});

	test("can't run a model of a provider an AI account stands for that the launch doesn't hold", () => {
		expect(grantsModel(["github-copilot"], "anthropic/claude-opus-5.5")).toBe(false);
		expect(grantsModel(["chatgpt"], "openai-api/gpt-6.1")).toBe(false);
	});

	test("leaves a model of no provider Chopin knows, or with no provider, to the client", () => {
		expect(grantsModel(["github-copilot"], "acme/large")).toBe(true);
		expect(grantsModel([], "large")).toBe(true);
	});
});
