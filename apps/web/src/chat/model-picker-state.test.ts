import { describe, expect, test } from "bun:test";

import {
	ACCOUNTS_OUTDATED,
	ACCOUNTS_STATUS,
	chooseLevel,
	chooseModel,
	composerModelNotice,
	fallbackNotice,
	LAST_KNOWN_OUTDATED,
	LAST_KNOWN_STATUS,
	levelSteps,
	matchesQuery,
	MODELS_OUTDATED,
	pendingLabel,
	pendingTrigger,
	pickerGroups,
	pickerOptions,
	pickerView,
	reasoningLevels,
	sameChoice,
	shownLevel,
	shownModel,
	triggerLabel,
	triggerText,
	triggerTitle,
	UNAVAILABLE_STATUS,
} from "./model-picker-state";

import { levelLabel } from "@chopin/protocol/model-choice";

import type { Chat } from "@chopin/protocol";
import type { PickerView, PlannerPlace } from "./model-picker-state";

let catalog: Chat.ModelCatalog = {
	models: [
		{
			id: "acme/large",
			name: "Large",
			provider: { id: "acme", name: "Acme" },
			description: "Slower and more careful.",
			thinkingLevels: ["off", "low", "high"],
		},
		{ id: "beta/mini", name: "Mini", provider: { id: "beta" }, description: "Quick answers." },
		{
			id: "acme/small",
			name: "Small",
			provider: { id: "acme", name: "Acme" },
			thinkingLevels: ["low", "high", "max"],
		},
	],
	default: { model: "acme/small" },
};

// Levels a client can report side by side that used to read alike once their case was changed.
let alikeLevels = ["xhigh", "extra high", "high", "High", "\u00df-fast", "SS-fast"];
let alike: Chat.ModelCatalog = {
	models: [{ id: "acme/odd", name: "Odd", thinkingLevels: alikeLevels }],
	default: { model: "acme/odd" },
};
let asking = (thinkingLevel: string) => ({ model: "acme/odd", thinkingLevel });

describe("what the picker lists", () => {
	test("groups by provider in the order each first appears, keeping the catalog's order inside one", () => {
		let groups = pickerGroups(catalog, undefined, "");
		expect(groups.map(group => [group.name, group.models.map(model => model.id)])).toEqual([
			["Acme", ["acme/large", "acme/small"]],
			["beta", ["beta/mini"]],
		]);
		expect(pickerOptions(groups).map(model => model.id)).toEqual([
			"acme/large",
			"acme/small",
			"beta/mini",
		]);
	});

	test("marks the model that will run, the agent's own while nobody chose", () => {
		let flat = (choice?: Chat.ModelChoice) => pickerOptions(pickerGroups(catalog, choice, ""));
		expect(flat().map(model => [model.id, model.selected])).toEqual([
			["acme/large", false],
			["acme/small", true],
			["beta/mini", false],
		]);
		expect(flat({ model: "beta/mini" }).filter(model => model.selected).map(model => model.id))
			.toEqual(["beta/mini"]);
		// A model that has gone leaves the default selected, as the server will run it.
		expect(flat({ model: "acme/gone" }).filter(model => model.selected).map(model => model.id))
			.toEqual(["acme/small"]);
	});

	test("lists no heading when no model names a provider, and Other beside providers that do", () => {
		let plain: Chat.ModelCatalog = { models: [{ id: "a", name: "A" }, { id: "b", name: "B" }] };
		expect(pickerGroups(plain, undefined, "").map(group => group.name)).toEqual([undefined]);
		let mixed: Chat.ModelCatalog = {
			models: [{ id: "a", name: "A" }, { id: "b", name: "B", provider: { id: "p" } }],
		};
		expect(pickerGroups(mixed, undefined, "").map(group => group.name)).toEqual(["Other", "p"]);
	});

	test("finds a model by any term in its name, id, provider or description, in any case", () => {
		let found = (query: string) =>
			pickerOptions(pickerGroups(catalog, undefined, query)).map(model => model.id);
		expect(found("")).toHaveLength(3);
		expect(found("LARGE")).toEqual(["acme/large"]);
		expect(found("beta")).toEqual(["beta/mini"]);
		expect(found("acme careful")).toEqual(["acme/large"]);
		expect(found("quick")).toEqual(["beta/mini"]);
		expect(found("  acme  ")).toEqual(["acme/large", "acme/small"]);
		expect(found("nothing like it")).toEqual([]);
		expect(pickerGroups(catalog, undefined, "nothing")).toEqual([]);
		expect(matchesQuery(catalog.models[0]!, "acme/large")).toBe(true);
	});
});

describe("what the trigger says", () => {
	test("names the agent's own model until somebody chooses, and asks for a choice where it names none", () => {
		expect(triggerText(catalog, undefined)).toEqual({ name: "Small" });
		expect(triggerText({ models: catalog.models }, undefined)).toEqual({ name: "Choose a model" });
		expect(shownModel({ models: catalog.models }, undefined)).toBeUndefined();
		// No word of the agent's own is ever "Default".
		expect(triggerLabel({ models: catalog.models }, undefined)).not.toMatch(/default/i);
	});

	test("adds the level that will run: the chosen one, else the agent's own for its own model", () => {
		expect(triggerText(catalog, { model: "acme/large", thinkingLevel: "high" })).toEqual({
			name: "Large",
			level: "high",
		});
		expect(triggerText(catalog, { thinkingLevel: "max" })).toEqual({ name: "Small", level: "max" });
		// A level its model does not offer is not shown.
		expect(triggerText(catalog, { model: "acme/large", thinkingLevel: "max" })).toEqual({
			name: "Large",
		});
		let levelled = { ...catalog, default: { model: "acme/small", thinkingLevel: "high" } };
		expect(triggerText(levelled, undefined)).toEqual({ name: "Small", level: "high" });
		expect(triggerText(levelled, { model: "acme/small" })).toEqual({
			name: "Small",
			level: "high",
		});
		// A level gone from the agent's own model falls back to the agent's own level, as the turn does.
		expect(triggerText(levelled, { thinkingLevel: "xhigh" })).toEqual({
			name: "Small",
			level: "high",
		});
		// Another model's own level is the agent's to say, and it has not said it.
		expect(triggerText(levelled, { model: "acme/large" })).toEqual({ name: "Large" });
		expect(shownLevel(levelled, { model: "acme/large" })).toBeUndefined();
		// A default level its model does not list is not one it runs.
		let unlisted = { ...catalog, default: { model: "acme/small", thinkingLevel: "off" } };
		expect(shownLevel(unlisted, undefined)).toBeUndefined();
	});

	test("gives the model, its level and what went missing as the name of the control", () => {
		expect(triggerLabel(catalog, undefined)).toBe("Model: Small");
		expect(triggerLabel(catalog, { model: "acme/large", thinkingLevel: "xhigh" })).toBe(
			"Model: Large, xhigh reasoning is no longer available for this model, so chopin used its default.",
		);
	});

	test("keeps the tooltip to the model and level, though the name also says what went missing", () => {
		expect(triggerTitle(catalog, undefined)).toBe("Model: Small");
		expect(triggerTitle(catalog, { model: "acme/large", thinkingLevel: "high" })).toBe(
			"Model: Large, reasoning high",
		);
		expect(triggerTitle(catalog, { model: "acme/gone", thinkingLevel: "high" })).toBe(
			"Model: Small",
		);
		expect(triggerLabel(catalog, { model: "acme/gone" })).toContain("no longer available");
	});

	test("shows each level exactly as it was reported, so levels that read alike stay two, in the trigger and its name", () => {
		let shown = alikeLevels.map(level => triggerText(alike, asking(level)).level);
		expect(shown).toEqual(["xhigh", "extra high", "high", "High", "\u00df-fast", "SS-fast"]);
		let named = alikeLevels.map(level => triggerLabel(alike, asking(level)));
		expect(named).toEqual([
			"Model: Odd, reasoning xhigh",
			"Model: Odd, reasoning extra high",
			"Model: Odd, reasoning high",
			"Model: Odd, reasoning High",
			"Model: Odd, reasoning \u00df-fast",
			"Model: Odd, reasoning SS-fast",
		]);
		let titles = alikeLevels.map(level => triggerTitle(alike, asking(level)));
		expect(titles).toEqual(named);
		for (let list of [shown, named, titles]) {
			expect(new Set(list).size).toBe(alikeLevels.length);
		}
	});

	test("asks for exactly the level that was picked, however it is spelled, in the order listed", () => {
		expect(reasoningLevels(alike, undefined).levels).toEqual(alikeLevels);
		for (let level of alikeLevels) {
			let asked = chooseLevel(alike, undefined, level);
			expect(asked).toEqual({ model: "acme/odd", thinkingLevel: level });
			expect(reasoningLevels(alike, asked).current).toBe(level);
		}
		expect(levelSteps(alikeLevels, "High").filter(step => step.checked).map(step => step.level))
			.toEqual(["High"]);
	});

	test("says what a gone model fell back to, and nothing when the choice stands", () => {
		expect(fallbackNotice(catalog, { model: "acme/gone" })).toBe(
			"acme/gone is no longer available, so chopin used its default model.",
		);
		expect(triggerLabel(catalog, { model: "acme/gone" })).toBe(
			"Model: Small, acme/gone is no longer available, so chopin used its default model.",
		);
		expect(fallbackNotice(catalog, { model: "acme/large", thinkingLevel: "low" })).toBeUndefined();
		expect(fallbackNotice(catalog, undefined)).toBeUndefined();
	});
});

describe("what the composer's strip says about the document's model", () => {
	let held = { catalog, choice: { model: "acme/large" } as Chat.ModelChoice, refusal: undefined };
	let unread = "This document's model choice couldn't be read, so chopin used its default model.";

	test("says nothing while the choice stands, and nothing where no model can be chosen", () => {
		expect(composerModelNotice(held, false)).toBeUndefined();
		expect(composerModelNotice(undefined, false)).toBeUndefined();
	});

	test("says the choice could not be read when the server ran the default for that reason, as information", () => {
		expect(composerModelNotice(held, true)).toEqual({ tone: "info", text: unread });
		// Even where the browser holds no catalog, the strip still tells what ran.
		expect(composerModelNotice(undefined, true)).toEqual({ tone: "info", text: unread });
	});

	test("keeps what a saved choice fell back from where the harness offers no models at all", () => {
		// The picker is gone (no control, no catalog), and the choice the document holds is still said.
		let gone = "acme/large is no longer available, so chopin used its default model.";
		expect(composerModelNotice(undefined, false, { model: "acme/large" })).toEqual({
			tone: "info",
			text: gone,
		});
		expect(composerModelNotice(undefined, false, { model: "acme/large", thinkingLevel: "high" }))
			.toEqual({ tone: "info", text: gone });
		expect(composerModelNotice(undefined, false, { thinkingLevel: "xhigh" })).toEqual({
			tone: "info",
			text: "xhigh reasoning is no longer available for this model, so chopin used its default.",
		});
		// What could not be read still comes before it, as it does with a catalog.
		expect(composerModelNotice(undefined, true, { model: "acme/large" })).toEqual({
			tone: "info",
			text: unread,
		});
	});

	test("says nothing of a default nobody chose, or of a choice the catalog offers", () => {
		expect(composerModelNotice(undefined, false, undefined)).toBeUndefined();
		expect(composerModelNotice(undefined, false, {})).toBeUndefined();
		// With a control, its own choice is the one that counts, not the stored one beside it.
		expect(composerModelNotice(held, false, { model: "acme/gone" })).toBeUndefined();
		expect(composerModelNotice({ ...held, choice: undefined }, false, { model: "acme/large" }))
			.toBeUndefined();
	});

	test("names a saved choice before and after the picker goes away", () => {
		let text = "Large is no longer available, so chopin used its default model.";
		let gone = { ...held, choice: { model: "acme/gone" }, modelName: "Large" };
		expect(composerModelNotice(gone, false)).toEqual({ tone: "info", text });
		expect(composerModelNotice(undefined, false, { model: "acme/gone" }, [], "Large"))
			.toEqual({ tone: "info", text });
		expect(triggerLabel(catalog, gone.choice, gone.modelName)).toBe(`Model: Small, ${text}`);
	});

	test("does not repeat a fallback already recorded in Chat, but keeps other notices", () => {
		let gone = { ...held, choice: { model: "acme/gone" } };
		let text = "acme/gone is no longer available, so chopin used its default model.";
		let entries = [{ id: "1", author: { kind: "system" as const }, text, ts: 1 }];
		expect(composerModelNotice(gone, false, undefined, entries)).toBeUndefined();
		expect(composerModelNotice(gone, true, undefined, entries)).toEqual({
			tone: "info",
			text: unread,
		});
		expect(composerModelNotice({ ...gone, refusal: "Refused" }, false, undefined, entries))
			.toEqual({ tone: "warning", text: "Refused" });
		expect(composerModelNotice(gone, false, undefined, [])).toEqual({ tone: "info", text });
		expect(
			composerModelNotice(gone, false, undefined, [{ ...entries[0]!, text: "Another notice" }]),
		)
			.toEqual({ tone: "info", text });
		expect(
			composerModelNotice(gone, false, undefined, [{
				...entries[0]!,
				author: { kind: "member", handle: "mona" },
			}]),
		)
			.toEqual({ tone: "info", text });
	});

	test("puts a refused choice first, then what could not be read, then a model that has gone", () => {
		let refused = { ...held, refusal: "That model isn't available." };
		expect(composerModelNotice(refused, true)).toEqual({
			tone: "warning",
			text: "That model isn't available.",
		});
		let gone = { ...held, choice: { model: "acme/gone" } };
		expect(composerModelNotice(gone, false)).toEqual({
			tone: "info",
			text: "acme/gone is no longer available, so chopin used its default model.",
		});
		expect(composerModelNotice(gone, true)).toEqual({ tone: "info", text: unread });
	});
});

describe("levels that read like a default", () => {
	test("are levels like any other, shown and asked for exactly as the model lists them", () => {
		let named: Chat.ModelCatalog = {
			models: [{ id: "acme/odd", name: "Odd", thinkingLevels: ["Default", "default", "high"] }],
			default: { model: "acme/odd", thinkingLevel: "high" },
		};
		expect(levelSteps(["Default", "default", "high"], "high").map(step => step.level)).toEqual([
			"Default",
			"default",
			"high",
		]);
		expect(chooseLevel(named, undefined, "Default")).toEqual({
			model: "acme/odd",
			thinkingLevel: "Default",
		});
		expect(chooseLevel(named, undefined, "default")).toEqual({
			model: "acme/odd",
			thinkingLevel: "default",
		});
		expect(triggerLabel(named, { thinkingLevel: "Default" })).toBe("Model: Odd, reasoning Default");
		expect(triggerLabel(named, {})).toBe("Model: Odd, reasoning high");
		expect(["Default", "default"].map(level => levelLabel(level))).toEqual(["Default", "default"]);
	});
});

describe("the reasoning control", () => {
	test("offers the levels of the model that will run, and hides for a model that has none", () => {
		expect(reasoningLevels(catalog, { model: "acme/large" })).toEqual({
			levels: ["off", "low", "high"],
			current: undefined,
		});
		expect(reasoningLevels(catalog, undefined).levels).toEqual(["low", "high", "max"]);
		expect(reasoningLevels(catalog, { model: "beta/mini" }).levels).toEqual([]);
		// A gone model has no levels of its own: the default's are offered.
		expect(reasoningLevels(catalog, { model: "acme/gone" }).levels).toEqual(["low", "high", "max"]);
	});
});

describe("a catalog that leaves fields empty", () => {
	// A client may report an empty description, list of levels, name or provider name; each is read
	// as none, and the model is still listed under what it can be called.
	let blank: Chat.ModelCatalog = {
		models: [
			{
				id: "p/one",
				name: "",
				provider: { id: "p", name: "" },
				description: "",
				thinkingLevels: [],
			},
			{ id: "p/two", name: "Two", thinkingLevels: ["low"] },
		],
		default: { model: "p/one" },
	};

	test("keeps a provider whose id is empty apart from the models that name no provider", () => {
		let mixed: Chat.ModelCatalog = {
			models: [
				{ id: "a", name: "A" },
				{ id: "b", name: "B", provider: { id: "", name: "Blank" } },
				{ id: "c", name: "C", provider: { id: "" } },
			],
		};
		let groups = pickerGroups(mixed, undefined, "");
		expect(groups.map(group => [group.name, group.models.map(model => model.id)])).toEqual([
			["Other", ["a"]],
			["Blank", ["b", "c"]],
		]);
		expect(new Set(groups.map(group => group.id)).size).toBe(2);
	});

	test("reads an empty list of levels as no reasoning control", () => {
		expect(reasoningLevels(blank, undefined)).toEqual({ levels: [], current: undefined });
		expect(reasoningLevels(blank, { model: "p/two" }).levels).toEqual(["low"]);
	});

	test("names a model by its id and a provider by its id when their names are empty", () => {
		let [group, ...others] = pickerGroups(blank, undefined, "");
		expect(others).toHaveLength(1);
		expect(group!.name).toBe("p");
		expect(group!.models.map(model => model.name)).toEqual(["p/one"]);
		expect(triggerText(blank, undefined)).toEqual({ name: "p/one" });
		expect(triggerLabel(blank, undefined)).toBe("Model: p/one");
		// A search still finds it by id, and an empty description matches nothing but adds nothing.
		expect(pickerOptions(pickerGroups(blank, undefined, "one")).map(model => model.id)).toEqual([
			"p/one",
		]);
	});
});

describe("what a pick asks for", () => {
	test("records the model chosen, the harness's own included, so the document keeps it", () => {
		expect(chooseModel(catalog, { model: "acme/large" }, "acme/small")).toEqual({
			model: "acme/small",
		});
		expect(chooseModel(catalog, undefined, "acme/small")).toEqual({ model: "acme/small" });
		expect(chooseModel(catalog, undefined, "acme/large")).toEqual({ model: "acme/large" });
	});

	test("records the level that runs with a model chosen alone, and the model with a level chosen alone", () => {
		let levelled = { ...catalog, default: { model: "acme/small", thinkingLevel: "high" } };
		// The agent's own level runs now, and the new model offers it.
		expect(chooseModel(levelled, undefined, "acme/large")).toEqual({
			model: "acme/large",
			thinkingLevel: "high",
		});
		// The level chosen comes first; the agent's own level is next where the model offers it.
		expect(chooseModel(levelled, { model: "acme/small", thinkingLevel: "low" }, "acme/large"))
			.toEqual({ model: "acme/large", thinkingLevel: "low" });
		expect(chooseModel(levelled, { model: "acme/small", thinkingLevel: "max" }, "acme/large"))
			.toEqual({ model: "acme/large", thinkingLevel: "high" });
		expect(chooseModel(levelled, undefined, "beta/mini")).toEqual({ model: "beta/mini" });
		// A level alone keeps the model that runs now with it.
		expect(chooseLevel(levelled, undefined, "low")).toEqual({
			model: "acme/small",
			thinkingLevel: "low",
		});
		// Both stand when the agent's own default moves.
		let moved = { ...levelled, default: { model: "acme/large", thinkingLevel: "off" } };
		let chosen = chooseLevel(levelled, undefined, "low");
		expect(triggerText(moved, chosen)).toEqual({ name: "Small", level: "low" });
	});

	test("a model chosen while it was the default stays chosen when the client's default moves", () => {
		let chosen = chooseModel(catalog, undefined, "acme/small");
		let moved = { ...catalog, default: { model: "acme/large" } };
		expect(shownModel(moved, chosen)?.id).toBe("acme/small");
		expect(triggerText(moved, chosen)).toEqual({ name: "Small" });
		expect(fallbackNotice(moved, chosen)).toBeUndefined();
		// Nobody chose: the document still follows the client's default.
		expect(shownModel(moved, undefined)?.id).toBe("acme/large");
	});

	test("keeps the level across a model that offers it and drops it across one that does not", () => {
		let high = { model: "acme/large", thinkingLevel: "high" };
		expect(chooseModel(catalog, high, "acme/small")).toEqual({
			model: "acme/small",
			thinkingLevel: "high",
		});
		expect(chooseModel(catalog, { model: "acme/small", thinkingLevel: "max" }, "acme/large"))
			.toEqual({ model: "acme/large" });
		expect(chooseModel(catalog, high, "beta/mini")).toEqual({ model: "beta/mini" });
	});

	test("never carries a gone model's level, or the gone model, into a new choice", () => {
		let gone = { model: "acme/gone", thinkingLevel: "high" };
		expect(chooseModel(catalog, gone, "beta/mini")).toEqual({ model: "beta/mini" });
		// A level chosen in its place is the agent's own model's, which runs now.
		expect(chooseLevel(catalog, gone, "low")).toEqual({
			model: "acme/small",
			thinkingLevel: "low",
		});
	});

	test("a level keeps the chosen model", () => {
		expect(chooseLevel(catalog, { model: "acme/large" }, "off")).toEqual({
			model: "acme/large",
			thinkingLevel: "off",
		});
		expect(chooseLevel({ models: catalog.models }, undefined, "low")).toEqual({
			thinkingLevel: "low",
		});
	});

	test("compares choices field by field", () => {
		expect(sameChoice(undefined, {})).toBe(true);
		expect(sameChoice({ model: "a" }, { model: "a" })).toBe(true);
		expect(sameChoice({ model: "a" }, { model: "a", thinkingLevel: "low" })).toBe(false);
		expect(sameChoice({ model: "a" }, undefined)).toBe(false);
	});
});

describe("a catalog that repeats an id or a level", () => {
	// All of it is valid on the wire, and Chopin keeps it as the client wrote it.
	let repeated: Chat.ModelCatalog = {
		models: [
			{
				id: "acme/a",
				name: "A, first",
				provider: { id: "acme", name: "Acme" },
				thinkingLevels: ["high", "off", "high", "default"],
			},
			{ id: "beta/b", name: "B", provider: { id: "beta", name: "Beta" } },
			{ id: "acme/a", name: "A, again", provider: { id: "acme", name: "Acme" } },
			{ id: "acme/a", name: "A, third" },
		],
		default: { model: "acme/a" },
	};

	test("lists every entry in the catalog's order and tells each apart", () => {
		let flat = pickerOptions(pickerGroups(repeated, undefined, ""));
		expect(flat.map(model => model.name)).toEqual(["A, first", "A, again", "B", "A, third"]);
		expect(new Set(flat.map(model => model.key)).size).toBe(flat.length);
	});

	test("selects only the first entry of the id that will run", () => {
		let flat = (choice?: Chat.ModelChoice) => pickerOptions(pickerGroups(repeated, choice, ""));
		expect(flat().filter(model => model.selected).map(model => model.name)).toEqual(["A, first"]);
		expect(flat({ model: "beta/b" }).filter(model => model.selected).map(model => model.name))
			.toEqual(["B"]);
	});

	test("keeps an entry's key while a search removes the others", () => {
		let key = (query: string, name: string) =>
			pickerOptions(pickerGroups(repeated, undefined, query)).find(model => model.name === name)
				?.key;
		expect(key("again", "A, again")).toBeDefined();
		expect(key("again", "A, again")).toBe(key("", "A, again"));
		expect(key("third", "A, third")).toBe(key("", "A, third"));
	});

	test("steps through every level once, checking the first that is the choice", () => {
		let steps = levelSteps(["high", "off", "high", "default"], "high");
		expect(steps.map(step => step.level)).toEqual(["high", "off", "high", "default"]);
		expect(new Set(steps.map(step => step.key)).size).toBe(steps.length);
		expect(steps.map(step => step.checked)).toEqual([true, false, false, false]);
	});

	test("takes a level named default for a level, and checks none where the level is not known", () => {
		let levels = ["off", "default"];
		expect(levelSteps(levels, undefined).map(step => step.checked)).toEqual([false, false]);
		expect(levelSteps(levels, "default").map(step => step.checked)).toEqual([false, true]);
		expect(levelSteps(levels, "default").map(step => step.key)).toEqual(
			levelSteps(levels, undefined).map(step => step.key),
		);
	});
});

describe("the pill that waits for the machine's models", () => {
	test("says the saved model by its catalog name and the saved level, else just Model", () => {
		expect(pendingTrigger({ model: "acme/large", thinkingLevel: "high" }, "Large")).toEqual({
			pending: true,
			name: "Large",
			level: "high",
		});
		// A model saved without the name a catalog gave it is not named by its id.
		expect(pendingTrigger({ model: "acme/large" })).toEqual({ pending: true, name: "Model" });
		expect(pendingTrigger({ thinkingLevel: "xhigh" })).toEqual({
			pending: true,
			name: "Model",
			level: "xhigh",
		});
		expect(pendingTrigger(undefined)).toEqual({ pending: true, name: "Model" });
	});

	test("is named for what it waits for, never as the real pill is", () => {
		expect(pendingLabel({ name: "Model" })).toBe("Loading the machine's models");
		expect(pendingLabel({ name: "Large", level: "high" })).toBe(
			"Loading the machine's models (Large, reasoning high)",
		);
		expect(pendingLabel({ name: "Model", level: "xhigh" })).toBe(
			"Loading the machine's models (reasoning xhigh)",
		);
		expect(pendingLabel({ name: "Large" })).not.toMatch(/^Model: /);
	});
});

describe("what the pill draws while the machine has yet to say which models it runs", () => {
	let live: Chat.ModelCatalog = { models: [{ id: "acme/large", name: "Large" }] };
	let before: Chat.ModelCatalog = {
		models: [{ id: "acme/large", name: "Large" }, { id: "acme/retired", name: "Retired" }],
	};
	let places: Array<PlannerPlace | undefined> = [
		"starting",
		"attached",
		"failed",
		"held",
		"away",
		"none",
		undefined,
	];
	let waits: Array<Chat.ModelState["waiting"]> = [
		undefined,
		{},
		{ choice: { model: "acme/large" }, modelName: "Large" },
		{ outdated: true },
		{ choice: { model: "acme/large" }, modelName: "Large", outdated: true },
	];
	let lists = [undefined, { catalog: before }, { catalog: { models: [] } }];
	let theirs: Chat.ModelCatalog = {
		models: [{ id: "acme/large", name: "Large" }, { id: "acme/new", name: "New" }],
	};
	let fromAccounts = [undefined, { catalog: theirs }, { catalog: { models: [] } }];

	/**
	 * Every state the pill can be asked about: the live list or none, the list from the person's
	 * accounts or none, a kept list or none, ...
	 */
	function* states() {
		for (let catalog of [undefined, live]) {
			for (let accounts of fromAccounts) {
				for (let lastKnown of lists) {
					for (let waiting of waits) {
						for (let place of places) yield { catalog, accounts, lastKnown, waiting, place };
					}
				}
			}
		}
	}

	function listOf(view: PickerView | undefined): Chat.ModelCatalog | undefined {
		return view && (view.kind === "live" || view.kind === "last-known" || view.kind === "accounts")
			? view.catalog
			: undefined;
	}

	test("a list drawn unmarked is always the live one, and a kept list is always marked with why", () => {
		for (let state of states()) {
			let view = pickerView(state);
			let label = JSON.stringify(state);
			if (view?.kind === "live") expect(view.catalog, label).toBe(state.catalog!);
			if (view?.kind === "last-known") {
				expect(state.catalog, label).toBeUndefined();
				expect(view.catalog, label).toBe(state.lastKnown!.catalog);
				expect(view.status, label).toBe(
					state.waiting?.outdated ? LAST_KNOWN_OUTDATED : LAST_KNOWN_STATUS[state.place!],
				);
			}
			// The live list, whenever there is one, is what is drawn.
			if (state.catalog) expect(view, label).toEqual({ kind: "live", catalog: live });
		}
	});

	test("a kept list is drawn at once wherever there is no live one nor one from the person's accounts", () => {
		for (let state of states()) {
			if (state.catalog || !state.lastKnown?.catalog.models.length || !state.place) continue;
			if (state.accounts?.catalog.models.length) continue;
			expect(listOf(pickerView(state)), JSON.stringify(state)).toBe(before);
		}
	});

	test("the list from the person's accounts is drawn at once wherever there is no live one, ahead of a kept list, and carries a note only while loading or outdated", () => {
		for (let state of states()) {
			let view = pickerView(state);
			let label = JSON.stringify(state);
			if (view?.kind === "accounts") {
				expect(state.catalog, label).toBeUndefined();
				expect(view.catalog, label).toBe(theirs);
				let expected = state.waiting?.outdated ? ACCOUNTS_OUTDATED : ACCOUNTS_STATUS[state.place!];
				expect(view.status, label).toBe(expected);
				if (expected === undefined) expect("status" in view, label).toBe(false);
			}
			if (state.catalog || !state.accounts?.catalog.models.length || !state.place) continue;
			expect(view, label).toMatchObject({ kind: "accounts", catalog: theirs });
		}
		for (let place of ["failed", "held", "away", "none"] as const) {
			expect(pickerView({ accounts: { catalog: theirs }, place })).toEqual({
				kind: "accounts",
				catalog: theirs,
				loading: false,
			});
		}
		for (let place of ["starting", "attached"] as const) {
			expect(pickerView({ accounts: { catalog: theirs }, place })).toEqual({
				kind: "accounts",
				catalog: theirs,
				status: "These models are from your AI accounts. The machine's own list is still loading.",
				loading: true,
			});
		}
	});

	test("never waits on a machine that isn't coming: it says why instead", () => {
		for (let state of states()) {
			let view = pickerView(state);
			let label = JSON.stringify(state);
			let outdated = state.waiting?.outdated === true;
			let coming = !outdated && (state.place === "starting" || state.place === "attached");
			if (view?.kind === "loading") expect(coming, label).toBe(true);
			if (view?.kind === "last-known") expect(view.loading, label).toBe(coming);
			if (view?.kind === "accounts") expect(view.loading, label).toBe(coming);
			let listless = !state.catalog && !state.lastKnown?.catalog.models.length
				&& !state.accounts?.catalog.models.length;
			// A machine that needs an update to list the accounts' models says so wherever it is.
			if (listless && outdated && state.place) {
				expect(view, label).toMatchObject({ kind: "unavailable", status: MODELS_OUTDATED });
			} else if (
				listless && (state.place === "failed" || state.place === "held" || state.place === "away")
			) {
				expect(view, label).toMatchObject({
					kind: "unavailable",
					status: UNAVAILABLE_STATUS[state.place],
				});
			}
		}
	});

	test("says the machine needs an update, and waits for nothing, while its list can't follow a change of AI accounts", () => {
		let waiting = { choice: { model: "acme/large" }, modelName: "Large", outdated: true as const };
		expect(pickerView({ waiting, place: "attached" })).toEqual({
			kind: "unavailable",
			name: "Large",
			status: "The machine needs an update to switch AI accounts.",
		});
		expect(pickerView({ waiting, accounts: { catalog: theirs }, place: "attached" })).toEqual({
			kind: "accounts",
			catalog: theirs,
			status:
				"These models are from your AI accounts. The machine needs an update to switch AI accounts.",
			loading: false,
		});
	});

	test("keeps the saved choice's words on a pill with no list", () => {
		let waiting = { choice: { model: "acme/large", thinkingLevel: "high" }, modelName: "Large" };
		expect(pickerView({ waiting, place: "starting" })).toEqual({
			kind: "loading",
			name: "Large",
			level: "high",
		});
		expect(pickerView({ waiting, place: "failed" })).toEqual({
			kind: "unavailable",
			name: "Large",
			level: "high",
			status: "The machine's models can't load right now.",
		});
		// No machine and nothing kept: nothing is drawn; the Planner's status says what to do.
		expect(pickerView({ waiting, place: "none" })).toBeUndefined();
		// A machine there that says no models are coming (it reported none): nothing either.
		expect(pickerView({ place: "starting" })).toBeUndefined();
		expect(pickerView({ place: "attached" })).toBeUndefined();
		// Away, the server holds the saved choice back: the pill says why with no model named.
		expect(pickerView({ place: "held" })).toEqual({
			kind: "unavailable",
			name: "Model",
			status: "The machine's models can't load right now.",
		});
	});

	test("its words name the machine, never the agent or its internals, nor the machine's state", () => {
		for (
			let text of [
				...Object.values(LAST_KNOWN_STATUS),
				...Object.values(ACCOUNTS_STATUS),
				...Object.values(UNAVAILABLE_STATUS),
				MODELS_OUTDATED,
				ACCOUNTS_OUTDATED,
				LAST_KNOWN_OUTDATED,
			]
		) {
			expect(text).not.toMatch(/planner|attach|chopin|decision/i);
			// The machine's state is its button's to say: Chat never draws it.
			expect(text).not.toMatch(
				/offline|connect|stepped away|no machine|couldn't start|kept|last seen/i,
			);
			expect(text).toMatch(/machine/);
		}
	});
});
