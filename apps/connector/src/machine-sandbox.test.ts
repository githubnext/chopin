import { expect, test } from "bun:test";
import { buildingWords, machineRecipes } from "./machine-sandbox";

test("connect says each image it builds, and that the Planner's is built now so the first document's Planner starts at once", () => {
	let recipes = (plannerInstall?: string) => [
		...machineRecipes({
			command: ["my-agent", "--acp"],
			install: ["npm install -g my-agent"],
			...plannerInstall
				? { plannerCommand: ["my-planner"], plannerInstall: [plannerInstall] }
				: {},
		}).values(),
	];
	expect(buildingWords(recipes())).toBe(
		"Building my-agent's image for its microVMs (a minute or two, once).",
	);
	let [agent, planner] = recipes("npm install -g my-planner");
	expect(buildingWords([agent!])).toBe(
		"Building my-agent's image for its microVMs (a minute or two, once).",
	);
	expect(buildingWords([planner!])).toBe(
		"Building the Planner's image (my-planner) for its microVMs (a minute or two, once, so the "
			+ "first document's Planner starts at once).",
	);
	// A Planner command that starts the agent's own program runs from the agent's image.
	expect(
		buildingWords([
			...machineRecipes({
				command: ["node", "agent.mjs"],
				install: ["true"],
				plannerCommand: ["node", "planner.mjs"],
				plannerInstall: ["true"],
			}).values(),
		]),
	).toBe(
		"Building one image for node and the Planner (node), whose installs are the same, for their "
			+ "microVMs (a minute or two, once, so the first document's Planner starts at once).",
	);
	expect(buildingWords(recipes("npm install -g my-agent"))).toBe(
		"Building one image for my-agent and the Planner (my-planner), whose installs are the same, "
			+ "for their microVMs (a minute or two, once, so the first document's Planner starts at "
			+ "once).",
	);
});

test("on Windows, what connect builds is named as tools for Windows sessions, never as an image for microVMs", () => {
	let [agent, planner] = machineRecipes({
		command: ["my-agent", "--acp"],
		install: ["npm install -g my-agent"],
		plannerCommand: ["my-planner"],
		plannerInstall: ["npm install -g my-planner"],
	}).values();
	expect(buildingWords([agent!], "win32")).toBe(
		"Building my-agent's tools for its Windows sessions (a minute or two, once).",
	);
	expect(buildingWords([planner!], "win32")).toBe(
		"Building the Planner's tools (my-planner) for its Windows sessions (a minute or two, once, so "
			+ "the first document's Planner starts at once).",
	);
	expect(buildingWords([agent!, planner!], "win32")).toBe(
		"Building one tools directory for my-agent and the Planner (my-planner), whose installs are the "
			+ "same, for their Windows sessions (a minute or two, once, so the first document's Planner "
			+ "starts at once).",
	);
});

test("an --install or --planner-install that isn't a whole command is refused before anything is built, naming it and why", () => {
	expect(() =>
		machineRecipes({ command: ["my-agent"], install: ["curl -fsSL https://example.com/a.sh |"] })
	).toThrow(
		'--install "curl -fsSL https://example.com/a.sh |" isn\'t a whole command: it ends with |, '
			+ "which the next command would finish. Give each --install one complete command, joining "
			+ "the lines of a longer one with ; or &&.",
	);
	expect(() =>
		machineRecipes({
			command: ["my-agent"],
			install: ["npm install -g my-agent"],
			plannerCommand: ["my-planner"],
			plannerInstall: ["cat > /tmp/p <<EOF"],
		})
	).toThrow(
		'--planner-install "cat > /tmp/p <<EOF" isn\'t a whole command: it starts a here-document',
	);
});
