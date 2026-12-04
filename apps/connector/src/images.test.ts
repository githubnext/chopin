import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	symlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { takeLock } from "./file-lock";
import {
	BUILD_PACKAGES,
	GUEST_PACKAGES,
	packageSources,
	TOOLCHAIN_PACKAGES,
} from "./guest-packages";
import {
	buildScript,
	builtInRecipe,
	dpkgRecords,
	ensureImages,
	type ImageBuilder,
	imageKey,
	type ImageRecipe,
	imageStore,
	incompleteCommand,
	installCommands,
	installInputs,
	layerGlibcCheck,
	powershellWord,
	pruneImages,
} from "./images";
import type { StartProbe } from "./workspace";

let scratch = await mkdtemp(join(tmpdir(), "chopin-images-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));

let children: ChildProcess[] = [];
afterEach(() => {
	for (let child of children.splice(0)) child.kill();
});

/** The number of a process that has exited. */
function exited() {
	return spawnSync(process.execPath, ["-e", ""]).pid!;
}

/** The number of another process, running until the test ends. */
function running() {
	let child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { stdio: "ignore" });
	children.push(child);
	return child.pid!;
}

/** The `k`th guard of a chopin taking the image lock of `key` over from the lock `lock`. */
function guardOf(key: string, lock: string, k = 1) {
	return `${key}.lock.takeover-${
		createHash("sha256").update(lock).digest("hex").slice(0, 16)
	}-${k}`;
}

/** `base` by another name, as another chopin may reach it: a chopin of its own here. */
async function alias(base: string) {
	let other = `${base}-${made++}`;
	await symlink(base, other);
	return other;
}

/** Every process started at tick 100, as Linux reads a start, `at` from the clock as it is now. */
const ticks: StartProbe = async () => ({ id: "ticks-100", at: Date.now() });

/** The same once the clock stepped 5 s forward: Linux then says each process started 5 s later. */
const stepped: StartProbe = async () => ({ id: "ticks-100", at: Date.now() + 5_000 });

/** Every process started at "now-<pid>". */
const now: StartProbe = async pid => ({ id: `now-${pid}`, at: 0 });

/** Where folder permissions can stand in for a file Windows holds: not on Windows, nor as root. */
const noPermissions = process.platform === "win32" || process.getuid?.() === 0;

/** Whether `promise` settles within `ms`. */
function within(promise: Promise<unknown>, ms: number) {
	return Promise.race([promise.then(() => true), Bun.sleep(ms).then(() => false)]);
}

let made = 0;
/** A folder of `files`, by path inside it, each with its content, and executable when it says. */
async function folder(files: Record<string, string | { content: string; executable: true }>) {
	let root = join(scratch, `folder-${made++}`);
	await mkdir(root, { mode: 0o700 });
	for (let [path, file] of Object.entries(files)) {
		await mkdir(join(root, path, ".."), { recursive: true, mode: 0o700 });
		let content = typeof file === "string" ? file : file.content;
		await writeFile(join(root, path), content, { mode: typeof file === "string" ? 0o600 : 0o700 });
	}
	return root;
}

const RECIPE: ImageRecipe = {
	name: "pdd",
	install: ["npm install -g /install-from/agent.tgz"],
	programs: ["agent"],
};
const USER = { uid: 1000, gid: 1000 };
const LAYER = "11111111-2222-4333-8444-555555555555";

/**
 * A builder that stands in for the build's microVM: its layer names the install it was made by,
 * and an image has the programs `installed` says that install puts in it. It records each build,
 * and holds each one until `release` is called when made `held`.
 */
function fakeBuilder(installed: Record<string, string[]>, { held = false } = {}) {
	let builds: string[][] = [];
	let checked: string[][] = [];
	let gate = Promise.withResolvers<void>();
	if (!held) gate.resolve();
	let started = Promise.withResolvers<void>();
	let builder: ImageBuilder = {
		async build(recipe, job) {
			builds.push(recipe.install);
			started.resolve();
			await gate.promise;
			await writeFile(job.layer, JSON.stringify({ install: recipe.install, uuid: job.uuid }));
		},
		async missing(image, programs) {
			checked.push(programs);
			let made = JSON.parse(await readFile(image.layer.path, "utf8")) as { install: string[] };
			let has = installed[made.install.join("\n")] ?? [];
			return programs.filter(program => !has.includes(program));
		},
	};
	return { builder, builds, checked, started: started.promise, release: gate.resolve };
}

let states = 0;
async function state() {
	let base = join(scratch, `state-${states++}`);
	await mkdir(base, { recursive: true, mode: 0o700 });
	return base;
}

function options(
	base: string,
	builder: ImageBuilder,
	heard: { building?: string[][]; waiting?: string[][] } = {},
) {
	return {
		base,
		layer: LAYER,
		user: USER,
		builder,
		building: (recipes: ImageRecipe[]) => heard.building?.push(recipes.map(item => item.name)),
		waiting: (recipes: ImageRecipe[]) => heard.waiting?.push(recipes.map(item => item.name)),
	};
}

const AGENT: ImageRecipe = {
	name: "agent",
	install: ["npm install -g agent"],
	programs: ["agent"],
};
const PLANNER: ImageRecipe = {
	name: "my-planner",
	install: ["npm install -g agent"],
	programs: ["my-planner"],
	runs: ["planner"],
};

describe("the folder --install-from names", () => {
	test("an image is built again when a file in it changes, is added or becomes executable", async () => {
		let key = async (files: Parameters<typeof folder>[0]) =>
			imageKey(RECIPE, LAYER, USER, await installInputs(await folder(files)));
		let first = await key({ "agent.tgz": "release 1", "deps/natives.tgz": "natives 1" });
		expect(await key({ "agent.tgz": "release 1", "deps/natives.tgz": "natives 1" })).toBe(first);
		expect(await key({ "agent.tgz": "release 2", "deps/natives.tgz": "natives 1" })).not.toBe(
			first,
		);
		expect(
			await key({ "agent.tgz": "release 1", "deps/natives.tgz": "natives 1", "extra.tgz": "x" }),
		).not.toBe(first);
		expect(
			await key({
				"agent.tgz": { content: "release 1", executable: true },
				"deps/natives.tgz": "natives 1",
			}),
		).not.toBe(first);
		// A file moved to another folder is another input.
		expect(await key({ "agent.tgz": "release 1", "natives.tgz": "natives 1" })).not.toBe(first);
	});

	test("the build gets a copy anyone may read, of exactly what the key was made of", async () => {
		let source = await folder({
			"agent.tgz": "release 1",
			"bin/setup": { content: "#!/bin/sh\n", executable: true },
		});
		let copy = join(scratch, "copy");
		await mkdir(copy);
		expect(await installInputs(source, copy)).toBe(await installInputs(source));
		expect(await Bun.file(join(copy, "agent.tgz")).text()).toBe("release 1");
		let mode = async (path: string) => (await stat(join(copy, path))).mode & 0o777;
		// The person's folder is theirs alone (0700); the build's nobody reads the copy.
		expect(await mode("agent.tgz")).toBe(0o644);
		expect(await mode("bin")).toBe(0o755);
		expect(await mode("bin/setup")).toBe(0o755);
	});

	test("a changed file builds the image again before the next launch is handed it", async () => {
		let inputs = await folder({ "agent.tgz": "release 1" });
		let recipes = new Map([["agent", { ...RECIPE, from: inputs }]]);
		let { builder, builds } = fakeBuilder({ "npm install -g /install-from/agent.tgz": ["agent"] });
		let base = await state();
		let first = await ensureImages(recipes, options(base, builder));
		await writeFile(join(inputs, "agent.tgz"), "release 2");
		let second = await ensureImages(recipes, options(base, builder));
		expect(builds).toHaveLength(2);
		expect(second.get("agent")!.layer.path).not.toBe(first.get("agent")!.layer.path);
	});

	test("a link in it is refused rather than followed to what it names on the host", async () => {
		let source = await folder({ "agent.tgz": "release 1" });
		await symlink("/etc/passwd", join(source, "passwd"));
		await chmod(source, 0o700);
		await expect(installInputs(source)).rejects.toThrow(
			`${
				join(source, "passwd")
			} isn't a file or a folder, and an image's build is given only those.`,
		);
	});
});

describe("the images a machine's launches run from", () => {
	test("an agent and a Planner with the same install share one image, built once and checked for both programs", async () => {
		let { builder, builds, checked } = fakeBuilder({
			"npm install -g agent": ["agent", "my-planner"],
		});
		let heard = { building: [] as string[][] };
		let images = await ensureImages(
			new Map([["agent", AGENT], ["my-planner", PLANNER]]),
			options(await state(), builder, heard),
		);
		expect(builds).toEqual([["npm install -g agent"]]);
		expect(checked).toEqual([["agent", "my-planner"]]);
		expect(heard.building).toEqual([["agent", "my-planner"]]);
		expect(images.get("my-planner")).toEqual(images.get("agent")!);
		// Which program a launch runs is no part of the key.
		expect(imageKey(PLANNER, LAYER, USER)).toBe(imageKey(AGENT, LAYER, USER));
	});

	test("a shared image without the Planner's program fails, saying so, and leaves no image", async () => {
		let { builder } = fakeBuilder({ "npm install -g agent": ["agent"] });
		let base = await state();
		let failed = await ensureImages(
			new Map([["agent", AGENT], ["my-planner", PLANNER]]),
			options(base, builder),
		).catch(error => error);
		expect(failed).toBeInstanceOf(Error);
		expect(failed.message).toBe(
			"The image agent and my-planner share was built, but has no my-planner: check its install "
				+ "commands.",
		);
		expect((await readdir(join(base, "images"))).filter(name => name.endsWith(".erofs")))
			.toEqual([]);
	});

	test("an image built for the agent alone is checked for the Planner's program when the Planner shares it, not built again", async () => {
		let base = await state();
		let { builder, builds, checked } = fakeBuilder({ "npm install -g agent": ["agent"] });
		let agent = await ensureImages(new Map([["agent", AGENT]]), options(base, builder));
		let heard = { building: [] as string[][] };
		let failed = await ensureImages(
			new Map([["agent", AGENT], ["my-planner", PLANNER]]),
			options(base, builder, heard),
		).catch(error => error);
		expect(failed.message).toBe(
			"The image agent and my-planner share has no my-planner: check its install commands.",
		);
		expect(builds).toHaveLength(1);
		expect(heard.building).toEqual([]);
		expect(checked).toEqual([["agent"], ["my-planner"]]);
		// The agent's image is kept, as good as it was.
		expect(await stat(agent.get("agent")!.layer.path).then(() => true)).toBe(true);

		let { builder: fixed, builds: rebuilt, checked: again } = fakeBuilder({
			"npm install -g agent": ["agent", "my-planner"],
		});
		let images = await ensureImages(
			new Map([["agent", AGENT], ["my-planner", PLANNER]]),
			options(base, fixed),
		);
		expect(rebuilt).toEqual([]);
		expect(again).toEqual([["my-planner"]]);
		expect(images.get("my-planner")).toEqual(agent.get("agent")!);
		// Once found there, it isn't checked again.
		await ensureImages(new Map([["my-planner", PLANNER]]), options(base, fixed));
		expect(again).toEqual([["my-planner"]]);
	});

	test("an agent and a Planner with different installs get an image each, one build and one line each", async () => {
		let planner = { ...PLANNER, install: ["npm install -g my-planner"] };
		let { builder, builds } = fakeBuilder({
			"npm install -g agent": ["agent"],
			"npm install -g my-planner": ["my-planner"],
		});
		let heard = { building: [] as string[][] };
		let images = await ensureImages(
			new Map([["agent", AGENT], ["my-planner", planner]]),
			options(await state(), builder, heard),
		);
		expect(builds).toEqual([["npm install -g agent"], ["npm install -g my-planner"]]);
		expect(heard.building).toEqual([["agent"], ["my-planner"]]);
		expect(images.get("my-planner")!.layer.path).not.toBe(images.get("agent")!.layer.path);
	});

	test("a Planner build that fails fails with the build's own words", async () => {
		let builder: ImageBuilder = {
			build: async () => {
				throw new Error("Couldn't build my-planner's image (exit 1):\nnpm error 404 my-planner");
			},
			missing: async () => [],
		};
		let failed = await ensureImages(
			new Map([["my-planner", { ...PLANNER, install: ["npm install -g my-planner"] }]]),
			options(await state(), builder),
		).catch(error => error);
		expect(failed.message).toBe(
			"Couldn't build my-planner's image (exit 1):\nnpm error 404 my-planner",
		);
	});

	test("a changed Planner install builds its own image before it is handed out, and the agent's stays", async () => {
		let base = await state();
		let changed = { ...PLANNER, install: ["npm install -g my-planner@2"] };
		let { builder, builds } = fakeBuilder({
			"npm install -g agent": ["agent", "my-planner"],
			"npm install -g my-planner@2": ["my-planner"],
		});
		let before = await ensureImages(
			new Map([["agent", AGENT], ["my-planner", PLANNER]]),
			options(base, builder),
		);
		let after = await ensureImages(
			new Map([["agent", AGENT], ["my-planner", changed]]),
			options(base, builder),
		);
		expect(builds).toEqual([["npm install -g agent"], ["npm install -g my-planner@2"]]);
		expect(after.get("agent")).toEqual(before.get("agent")!);
		let made = JSON.parse(await readFile(after.get("my-planner")!.layer.path, "utf8"));
		expect(made.install).toEqual(["npm install -g my-planner@2"]);
	});
});

describe("one build of an image at a time", () => {
	test("two chopins that need one image at once run one build, and the second waits for it", async () => {
		let base = await state();
		let { builder, builds, started, release } = fakeBuilder(
			{ "npm install -g agent": ["agent", "my-planner"] },
			{ held: true },
		);
		let heard = { building: [] as string[][], waiting: [] as string[][] };
		let recipes = new Map([["agent", AGENT], ["my-planner", PLANNER]]);
		let first = ensureImages(recipes, options(base, builder, heard));
		await started;
		let second = ensureImages(recipes, options(base, builder, heard));
		// The second finds the build under way and waits; nothing more starts.
		while (!heard.waiting.length) await Bun.sleep(10);
		expect(builds).toHaveLength(1);
		release();
		let [one, two] = await Promise.all([first, second]);
		expect(builds).toHaveLength(1);
		expect(heard.building).toEqual([["agent", "my-planner"]]);
		expect(heard.waiting).toEqual([["agent", "my-planner"]]);
		expect(two.get("my-planner")).toEqual(one.get("my-planner")!);
	});

	test.skipIf(process.platform === "win32")(
		"a build a chopin that died left under way is taken over",
		async () => {
			let base = await state();
			let key = imageKey(AGENT, LAYER, USER);
			await mkdir(join(base, "images"), { recursive: true });
			// A process that has exited, whose number no process has now.
			let dead = spawnSync("true").pid!;
			await writeFile(join(base, "images", `${key}.lock`), JSON.stringify({ pid: dead }));
			let { builder, builds } = fakeBuilder({ "npm install -g agent": ["agent"] });
			await ensureImages(new Map([["agent", AGENT]]), options(base, builder));
			expect(builds).toHaveLength(1);
			let names = (await readdir(join(base, "images"))).filter(name => name !== "leases");
			expect(names).toHaveLength(2);
			expect(names).toContain(`${key}.json`);
			expect(names.find(name => name.endsWith(".erofs"))).toStartWith(`${key}.`);
		},
	);

	test("two chopins that both find a dead chopin's lock build the image once, and its record names its layer", async () => {
		let base = await state();
		let key = imageKey(AGENT, LAYER, USER);
		await mkdir(join(base, "images"), { recursive: true });
		// A chopin whose number another process has now: the one that held the lock died.
		await writeFile(
			join(base, "images", `${key}.lock`),
			JSON.stringify({ pid: running(), processStart: "a start long gone" }),
		);
		let { builder, builds, started, release } = fakeBuilder(
			{ "npm install -g agent": ["agent"] },
			{ held: true },
		);
		let recipes = new Map([["agent", AGENT]]);
		let images = Promise.all([
			ensureImages(recipes, options(base, builder)),
			ensureImages(recipes, options(await alias(base), builder)),
		]);
		await started;
		await Bun.sleep(200);
		release();
		let made = await images;
		expect(builds).toHaveLength(1);
		let record = JSON.parse(await readFile(join(base, "images", `${key}.json`), "utf8"));
		for (let image of made) {
			expect(image.get("agent")!.layer.uuid).toBe(record.uuid);
			let made = JSON.parse(await readFile(image.get("agent")!.layer.path, "utf8"));
			expect(made.uuid).toBe(record.uuid);
		}
	});

	test("a chopin that died taking over a dead chopin's lock doesn't stop those taking it over after, who build once", async () => {
		let base = await state();
		let key = imageKey(AGENT, LAYER, USER);
		let images = join(base, "images");
		await mkdir(images, { recursive: true });
		let left = JSON.stringify({ pid: exited(), nonce: "left" });
		await writeFile(join(images, `${key}.lock`), left);
		await writeFile(join(images, guardOf(key, left)), JSON.stringify({ pid: exited() }));
		let { builder, builds, started, release } = fakeBuilder(
			{ "npm install -g agent": ["agent"] },
			{ held: true },
		);
		let recipes = new Map([["agent", AGENT]]);
		let elsewhere = await alias(base);
		let all = Promise.all(
			[base, elsewhere, base].map(path => ensureImages(recipes, options(path, builder))),
		);
		await started;
		await Bun.sleep(200);
		release();
		await all;
		expect(builds).toHaveLength(1);
		expect((await readdir(images)).filter(name => name.includes(".lock"))).toEqual([]);
	});

	test("a lock a stopped machine never finished writing is taken over", async () => {
		let base = await state();
		let key = imageKey(AGENT, LAYER, USER);
		await mkdir(join(base, "images"), { recursive: true });
		await writeFile(join(base, "images", `${key}.lock`), Buffer.alloc(64));
		let { builder, builds } = fakeBuilder({ "npm install -g agent": ["agent"] });
		let made = ensureImages(new Map([["agent", AGENT]]), options(base, builder));
		expect(await within(made, 2_000)).toBe(true);
		expect(builds).toHaveLength(1);
	});

	test("a guard a stopped machine never finished writing doesn't stop a takeover", async () => {
		let base = await state();
		let key = imageKey(AGENT, LAYER, USER);
		let images = join(base, "images");
		await mkdir(images, { recursive: true });
		let left = JSON.stringify({ pid: exited(), nonce: "left" });
		await writeFile(join(images, `${key}.lock`), left);
		await writeFile(join(images, guardOf(key, left)), Buffer.alloc(64));
		let { builder, builds } = fakeBuilder({ "npm install -g agent": ["agent"] });
		let made = ensureImages(new Map([["agent", AGENT]]), options(base, builder));
		expect(await within(made, 2_000)).toBe(true);
		expect(builds).toHaveLength(1);
		expect((await readdir(images)).filter(name => name.includes(".lock"))).toEqual([]);
	});

	test("a guard this chopin left behind, as one it couldn't remove, stops neither it nor the next", async () => {
		let base = await state();
		let key = imageKey(AGENT, LAYER, USER);
		let images = join(base, "images");
		await mkdir(images, { recursive: true });
		let left = JSON.stringify({ pid: exited(), nonce: "left" });
		await writeFile(join(images, `${key}.lock`), left);
		await writeFile(
			join(images, guardOf(key, left)),
			JSON.stringify({ pid: process.pid, started: Date.now(), nonce: "left behind" }),
		);
		let { builder, builds } = fakeBuilder({ "npm install -g agent": ["agent"] });
		let made = ensureImages(new Map([["agent", AGENT]]), options(base, builder));
		expect(await within(made, 2_000)).toBe(true);
		expect(builds).toHaveLength(1);
	});

	test(
		"a lock names when its holder started, so a clock that steps forward never takes it from a live chopin",
		async () => {
			let base = await state();
			let key = imageKey(AGENT, LAYER, USER);
			let lock = join(base, "images", `${key}.lock`);
			let { builder, builds, started, release } = fakeBuilder(
				{ "npm install -g agent": ["agent"] },
				{ held: true },
			);
			let recipes = new Map([["agent", AGENT]]);
			let first = ensureImages(recipes, { ...options(base, builder), probe: ticks });
			await started;
			// The lock as another chopin, a process of its own, would hold it.
			let other = running();
			let held = JSON.parse(await readFile(lock, "utf8"));
			await writeFile(lock, JSON.stringify({ ...held, pid: other }));
			// The clock steps 5 s forward.
			let second = ensureImages(recipes, {
				...options(await alias(base), builder),
				probe: stepped,
			});
			expect(await within(second, 1_000)).toBe(false);
			expect(builds).toHaveLength(1);
			release();
			await first;
			children.splice(0).forEach(child => child.kill());
			await second;
			expect(builds).toHaveLength(1);
		},
		15_000,
	);

	test("a lock of a chopin that died is taken over at once, though its number was given again soon after", async () => {
		let base = await state();
		let key = imageKey(AGENT, LAYER, USER);
		let lock = join(base, "images", `${key}.lock`);
		let { builder, builds, started, release } = fakeBuilder(
			{ "npm install -g agent": ["agent"] },
			{ held: true },
		);
		let recipes = new Map([["agent", AGENT]]);
		let first = ensureImages(recipes, { ...options(base, builder), probe: now });
		await started;
		let held = JSON.parse(await readFile(lock, "utf8"));
		release();
		await first;
		// Its holder died, and half a second after it took the lock another process got its number.
		let other = running();
		await writeFile(lock, JSON.stringify({ ...held, pid: other }));
		let second = ensureImages(recipes, {
			...options(await alias(base), builder),
			probe: async pid =>
				pid === other ? { id: "a later start", at: held.started + 500 } : now(pid),
		});
		expect(await within(second, 2_000)).toBe(true);
		expect(builds).toHaveLength(1);
	});

	test("a chopin whose lease went with its images leases them again before it uses one, and pruning keeps it", async () => {
		let base = await state();
		let images = join(base, "images");
		let { builder, builds } = fakeBuilder({ "npm install -g agent": ["agent"] });
		let store = await imageStore(new Map([["agent", AGENT]]), options(base, builder));
		await store.ready();
		// Its images are removed while it runs, and a launch makes its image again.
		await rm(images, { recursive: true, force: true });
		let made = await store.image("agent");
		expect(builds).toHaveLength(2);
		// Another chopin, which uses none of them, prunes.
		await pruneImages(await alias(base), []);
		expect(await readdir(images)).toContain(basename(made.layer.path));
	});

	test("an image whose lease went while its chopin waited for its lock is leased again before it is used", async () => {
		let base = await state();
		let key = imageKey(AGENT, LAYER, USER);
		let leases = join(base, "images", "leases");
		let { builder } = fakeBuilder({ "npm install -g agent": ["agent"] });
		// Another chopin holds the image's lock.
		await mkdir(join(base, "images"), { recursive: true });
		let theirs = await takeLock(join(await alias(base), "images", `${key}.lock`), { probe: now });
		let heard = { waiting: [] as string[][] };
		let made = ensureImages(new Map([["agent", AGENT]]), {
			...options(base, builder, heard),
			probe: now,
		});
		while (!heard.waiting.length) await Bun.sleep(10);
		// The lease goes while this chopin waits, as with a folder removed under it.
		let name = (await readdir(leases)).find(name => name.endsWith(".json"))!;
		await rm(join(leases, name));
		await theirs();
		await made;
		expect(await readdir(leases)).toContain(name);
	});

	test.skipIf(noPermissions)("pruning removes nothing while the leases can't be read", async () => {
		let base = await state();
		let images = join(base, "images");
		let { builder } = fakeBuilder({ "npm install -g agent": ["agent"] });
		let store = await imageStore(new Map([["agent", AGENT]]), options(await alias(base), builder));
		await store.ready();
		let before = (await readdir(images)).sort();
		// The leases can be added to and removed from, but not listed, for a moment.
		await chmod(join(images, "leases"), 0o300);
		await pruneImages(base, []).finally(() => chmod(join(images, "leases"), 0o700));
		expect((await readdir(images)).sort()).toEqual(before);
	});

	test.skipIf(noPermissions)(
		"pruning keeps an image whose record can't be read for a moment, and its layer",
		async () => {
			let base = await state();
			let images = join(base, "images");
			let key = imageKey(AGENT, LAYER, USER);
			let { builder } = fakeBuilder({ "npm install -g agent": ["agent"] });
			await ensureImages(new Map([["agent", AGENT]]), options(base, builder));
			let before = (await readdir(images)).sort();
			let record = join(images, `${key}.json`);
			await chmod(record, 0o000);
			await pruneImages(base, [key]).finally(() => chmod(record, 0o600));
			expect((await readdir(images)).sort()).toEqual(before);
		},
	);

	test("pruning removes what chopins that died left of the leases' lock", async () => {
		let base = await state();
		let leases = join(base, "images", "leases");
		await mkdir(leases, { recursive: true });
		let dead = exited();
		await writeFile(join(leases, `lock-${dead}-abcd`), JSON.stringify({ pid: dead, nonce: "h" }));
		await writeFile(
			join(leases, "lock.takeover-0123456789abcdef-1"),
			JSON.stringify({ pid: dead, nonce: "g" }),
		);
		await pruneImages(base, []);
		expect(await readdir(leases)).toEqual([]);
	});

	test("a lease says when it was written, so a dead chopin's is told from a process given its number later", async () => {
		let base = await state();
		let images = join(base, "images");
		let leases = join(images, "leases");
		let { builder } = fakeBuilder({ "npm install -g agent": ["agent"] });
		// This chopin's start couldn't be read as it leased.
		await ensureImages(new Map([["agent", AGENT]]), {
			...options(base, builder),
			probe: async () => undefined,
		});
		let name = (await readdir(leases)).find(name => name.endsWith(".json"))!;
		let written = JSON.parse(await readFile(join(leases, name), "utf8"));
		expect(written.pid).toBe(process.pid);
		expect(typeof written.started).toBe("number");
		// It died, and an hour later another process got its number.
		let other = running();
		await rm(join(leases, name));
		await writeFile(join(leases, `${other}-left.json`), JSON.stringify({ ...written, pid: other }));
		await pruneImages(base, [], async pid => ({ id: `s${pid}`, at: written.started + 3_600_000 }));
		expect(await readdir(images)).toEqual(["leases"]);
		expect(await readdir(leases)).toEqual([]);
	});

	test.skipIf(process.platform === "win32")(
		"pruning never removes the lock of a chopin that took it over while pruning looked at it",
		async () => {
			let base = await state();
			let key = imageKey(AGENT, LAYER, USER);
			await mkdir(join(base, "images"), { recursive: true });
			let lock = join(base, "images", `${key}.lock`);
			let other = running();
			await writeFile(lock, JSON.stringify({ pid: other, processStart: "a start long gone" }));
			let looked = Promise.withResolvers<void>();
			let carryOn = Promise.withResolvers<void>();
			// Pruning finds the dead chopin's lock and stops there a moment.
			let pruning = pruneImages(base, [], async pid => {
				if (pid === other) {
					looked.resolve();
					await carryOn.promise;
				}
				return now(pid);
			});
			await looked.promise;
			// Meanwhile another chopin takes it over, as one from before leases would to build.
			let theirs = join(await alias(base), "images", `${key}.lock`);
			let release = await takeLock(theirs, { probe: now });
			carryOn.resolve();
			await pruning;
			expect(JSON.parse(await readFile(lock, "utf8")).pid).toBe(process.pid);
			await release();
			expect(await readdir(join(base, "images"))).not.toContain(`${key}.lock`);
		},
	);

	test("pruning leaves alone a key a live chopin is taking over the lock of", async () => {
		let base = await state();
		let images = join(base, "images");
		await mkdir(images, { recursive: true });
		let left = JSON.stringify({ pid: exited(), nonce: "left" });
		await writeFile(join(images, "e5.lock"), left);
		await writeFile(join(images, guardOf("e5", left)), JSON.stringify({ pid: running() }));
		await writeFile(join(images, "e5.json"), "{}");
		await pruneImages(base, []);
		expect((await readdir(images)).sort()).toEqual([
			"e5.json",
			"e5.lock",
			guardOf("e5", left),
			"leases",
		]);
	});

	test("pruning keeps the file of a chopin waiting for a key's lock, however long it waited", async () => {
		let base = await state();
		let images = join(base, "images");
		await mkdir(images, { recursive: true });
		let waiting = `f6.lock-${process.pid + 1}-abcd`;
		await writeFile(join(images, waiting), JSON.stringify({ pid: running(), nonce: "waiting" }));
		let long = new Date(Date.now() - 120_000);
		await utimes(join(images, waiting), long, long);
		await writeFile(join(images, "f6.json"), "{}");
		await pruneImages(base, []);
		expect((await readdir(images)).sort()).toEqual([waiting, "leases"]);
	});

	test("a chopin leases the images it uses as it opens them, and pruning keeps what a live chopin leases", async () => {
		let base = await state();
		let images = join(base, "images");
		let { builder } = fakeBuilder({
			"npm install -g agent": ["agent"],
			"npm install -g other": ["other"],
		});
		// Two chopins on one state directory, each running an agent of its own.
		let mine = await imageStore(new Map([["agent", AGENT]]), options(base, builder));
		await mine.ready();
		let other: ImageRecipe = {
			name: "other",
			install: ["npm install -g other"],
			programs: ["other"],
		};
		let theirs = await imageStore(
			new Map([["other", other]]),
			options(await alias(base), builder),
		);
		await theirs.ready();
		let leased = await readdir(join(images, "leases"));
		expect(leased.filter(name => name.endsWith(".json"))).toHaveLength(2);
		let before = (await readdir(images)).filter(name => !name.startsWith("leases")).sort();
		await pruneImages(base, mine.keys());
		expect((await readdir(images)).filter(name => !name.startsWith("leases")).sort()).toEqual(
			before,
		);
	});

	test("pruning keeps the layer an image's record names as pruning takes its lock, though a build ended meanwhile", async () => {
		let base = await state();
		let key = imageKey(AGENT, LAYER, USER);
		let images = join(base, "images");
		let checking = Promise.withResolvers<void>();
		let checked = Promise.withResolvers<void>();
		let { builder: made } = fakeBuilder({ "npm install -g agent": ["agent"] });
		// A build that has made its layer and is checking it, its record not written yet.
		let builder: ImageBuilder = {
			build: made.build,
			async missing() {
				checking.resolve();
				await checked.promise;
				return [];
			},
		};
		let other = running();
		let store = await imageStore(new Map([["agent", AGENT]]), {
			...options(await alias(base), builder),
			probe: now,
		});
		let ready = store.ready();
		await checking.promise;
		// Its lock as that of another chopin, a process of its own.
		let lock = join(images, `${key}.lock`);
		await writeFile(
			lock,
			JSON.stringify({ ...JSON.parse(await readFile(lock, "utf8")), pid: other }),
		);
		let looked = Promise.withResolvers<void>();
		let carryOn = Promise.withResolvers<void>();
		let pruning = pruneImages(base, [], async pid => {
			if (pid === other) {
				looked.resolve();
				await carryOn.promise;
			}
			return now(pid);
		});
		await looked.promise;
		// The build ends, and that chopin lets its lock go.
		checked.resolve();
		await ready;
		await rm(lock);
		carryOn.resolve();
		await pruning;
		let record = JSON.parse(await readFile(join(images, `${key}.json`), "utf8"));
		expect(await readdir(images)).toContain(record.layer);
	});

	test("a lease that couldn't be written is written the next time, before its images are used", async () => {
		let base = await state();
		let { builder } = fakeBuilder({
			"npm install -g agent": ["agent"],
			"npm install -g other": ["other"],
		});
		await imageStore(new Map([["agent", AGENT]]), options(base, builder));
		let leases = join(base, "images", "leases");
		let name = (await readdir(leases)).find(name => name.endsWith(".json"));
		// A disk that refuses the lease's next write for a moment.
		await mkdir(join(leases, `${name}.tmp`));
		let other: ImageRecipe = {
			name: "other",
			install: ["npm install -g other"],
			programs: ["other"],
		};
		await expect(imageStore(new Map([["other", other]]), options(base, builder))).rejects.toThrow();
		await rm(join(leases, `${name}.tmp`), { recursive: true });
		let store = await imageStore(new Map([["other", other]]), options(base, builder));
		let leased = JSON.parse(await readFile(join(leases, name!), "utf8"));
		expect(leased.keys).toEqual(expect.arrayContaining(store.keys()));
	});

	test("pruning keeps what a chopin still running leases, and forgets the leases of those gone", async () => {
		let base = await state();
		let images = join(base, "images");
		await mkdir(join(images, "leases"), { recursive: true });
		for (let name of ["g7.erofs", "g7.json", "h8.erofs", "h8.json"]) {
			await writeFile(join(images, name), "{}");
		}
		let live = `${running()}-aaaa.json`;
		let gone = `${exited()}-bbbb.json`;
		await writeFile(
			join(images, "leases", live),
			JSON.stringify({ pid: Number.parseInt(live), keys: ["g7"] }),
		);
		await writeFile(
			join(images, "leases", gone),
			JSON.stringify({ pid: Number.parseInt(gone), keys: ["h8"] }),
		);
		await pruneImages(base, []);
		expect((await readdir(images)).sort()).toEqual(["g7.erofs", "g7.json", "leases"]);
		expect((await readdir(join(images, "leases"))).filter(name => name.endsWith(".json"))).toEqual([
			live,
		]);
	});

	test.skipIf(process.platform === "win32")(
		"pruning keeps an image another chopin is building, and removes what a chopin that died left",
		async () => {
			let base = await state();
			let images = join(base, "images");
			await mkdir(join(images, "cache"), { recursive: true });
			let names = {
				kept: ["a1.erofs", "a1.json"],
				left: ["a1.11111111-2222-4333-8444-555555555555.erofs", "a1.building-9"],
				building: ["b2.lock", "b2.building-1234"],
				unused: ["c3.erofs", "c3.json"],
				abandoned: ["d4.lock", "d4.building-5678"],
			};
			for (let name of Object.values(names).flat()) {
				if (name.includes(".building-")) await mkdir(join(images, name));
				else await writeFile(join(images, name), "");
			}
			// A record from before records named their layer: its layer is `<key>.erofs`.
			await writeFile(join(images, "a1.json"), "{}");
			await writeFile(join(images, "b2.lock"), JSON.stringify({ pid: running() }));
			await writeFile(join(images, "d4.lock"), JSON.stringify({ pid: exited() }));
			await pruneImages(base, ["a1"]);
			expect((await readdir(images)).sort()).toEqual(
				["a1.erofs", "a1.json", "b2.building-1234", "b2.lock", "cache", "leases"],
			);
		},
	);
});

describe("launches that ask for an image while it is made", () => {
	test("ten that ask at once for an image that is gone share one build, and each gets the image it made", async () => {
		let base = await state();
		let { builder, builds, started, release } = fakeBuilder(
			{ "npm install -g agent": ["agent", "my-planner"] },
			{ held: true },
		);
		let store = await imageStore(new Map([["my-planner", PLANNER]]), options(base, builder));
		let asked = Array.from({ length: 10 }, () => store.image("my-planner"));
		await started;
		expect(store.found("my-planner")).toBeUndefined();
		release();
		let images = await Promise.all(asked);
		expect(builds).toHaveLength(1);
		expect(new Set(images.map(image => image.layer.uuid)).size).toBe(1);
		expect(store.found("my-planner")).toEqual(images[0]!);
	});

	test("a build that fails fails all ten with its words, and the next ask builds again", async () => {
		let base = await state();
		let attempts = 0;
		let builder: ImageBuilder = {
			async build(_recipe, job) {
				if (++attempts === 1) {
					await Bun.sleep(50);
					throw new Error("Couldn't build my-planner's image (exit 1):\nnpm error 404 my-planner");
				}
				await writeFile(job.layer, JSON.stringify({ install: ["npm install -g agent"] }));
			},
			missing: async () => [],
		};
		let store = await imageStore(new Map([["my-planner", PLANNER]]), options(base, builder));
		let failed = await Promise.all(
			Array.from(
				{ length: 10 },
				() => store.image("my-planner").catch((error: Error) => error.message),
			),
		);
		expect(failed).toEqual(
			Array(10).fill("Couldn't build my-planner's image (exit 1):\nnpm error 404 my-planner"),
		);
		expect(attempts).toBe(1);
		await store.image("my-planner");
		expect(attempts).toBe(2);
	});
});

describe("an image's install commands", () => {
	/** Runs `install` as the build's shell runs it, in a folder of its own; what it did there. */
	async function ran(install: string[]) {
		let cwd = await mkdtemp(join(scratch, "install-"));
		let script = ["set -eu", ...installCommands(install)].join("\n");
		let done = spawnSync("/bin/sh", ["-c", script], { cwd, encoding: "utf8" });
		let left = (await readdir(cwd, { recursive: true })).sort();
		return { code: done.status, stderr: done.stderr, left };
	}

	test.skipIf(process.platform === "win32")(
		"a failure anywhere in a command stops the build there, saying which: a command, an && list's first step, a pipe's first command",
		async () => {
			let failed = await ran(["touch first", "false && touch skipped", "touch after"]);
			expect(failed.code).toBe(1);
			expect(failed.left).toEqual(["first"]);
			expect(failed.stderr).toBe("chopin: install command 2 of 3 failed (exit 1)\n");
			let plain = await ran(["touch first", "exit 3", "touch after"]);
			expect([plain.code, plain.left]).toEqual([3, ["first"]]);
			expect(plain.stderr).toBe("chopin: install command 2 of 3 failed (exit 3)\n");
			// As `curl … | sh` whose download failed: sh ran on nothing, and succeeded.
			let piped = await ran(["false | cat", "touch after"]);
			expect([piped.code, piped.left]).toEqual([1, []]);
			expect(piped.stderr).toBe("chopin: install command 1 of 2 failed (exit 1)\n");
			let listed = await ran(["touch first; false; touch skipped", "touch after"]);
			expect([listed.left, listed.stderr]).toEqual([
				["first"],
				"chopin: install command 1 of 2 failed (exit 1)\n",
			]);
		},
	);

	test.skipIf(process.platform === "win32")(
		"commands that succeed all run, in one shell, so a cd or a variable carries to the next, and say nothing",
		async () => {
			let done = await ran(["mkdir sub && cd sub", "touch inside", "X=set", 'touch "$X"']);
			expect([done.code, done.stderr]).toEqual([0, ""]);
			expect(done.left).toEqual(["sub", "sub/inside", "sub/set"]);
			let { left } = await ran(["mkdir sub", "cd sub && touch inside # a comment"]);
			expect(left).toEqual(["sub", "sub/inside"]);
			// What fails after the install commands is the build's own failure, not theirs.
			let script = ["set -eu", ...installCommands(["true"]), "exit 4"].join("\n");
			let after = spawnSync("/bin/sh", ["-c", script], { encoding: "utf8" });
			expect([after.status, after.stderr]).toEqual([4, ""]);
		},
	);

	test("an install command must be whole: one that a next line would finish is refused, saying why", () => {
		expect(incompleteCommand("npm install -g a && \\")).toBe(
			"ends with \\, which continues it on the next line",
		);
		for (let operator of ["&&", "||", "|"]) {
			expect(incompleteCommand(`curl -fsSL https://example.com/install.sh ${operator}  `)).toBe(
				`ends with ${operator}, which the next command would finish`,
			);
		}
		expect(incompleteCommand("cat > /tmp/a <<EOF")).toBe(
			"starts a here-document (<<EOF) it doesn't end",
		);
		expect(incompleteCommand("cat > /tmp/a <<'EOF'\nhello\nEOF")).toBeUndefined();
		expect(incompleteCommand("cat > /tmp/a <<-EOF\n\thello\n\tEOF")).toBeUndefined();
		expect(incompleteCommand('grep -q x <<< "$X" || true')).toBeUndefined();
		expect(incompleteCommand("npm install -g a && npm install -g b")).toBeUndefined();
	});
});

test.skipIf(process.platform === "win32")(
	"a build whose layer's libc6 isn't the one the C toolchain is for stops at once, saying both",
	async () => {
		let glibc = TOOLCHAIN_PACKAGES.find(item => item.name === "libc6-dev")!.version;
		let built = async (libc6?: string) => {
			let root = await mkdtemp(join(scratch, "layer-"));
			await mkdir(join(root, "var", "lib", "dpkg"), { recursive: true });
			let status = [
				"Package: libc-bin\nStatus: install ok installed\nVersion: 9.9\n",
				...libc6 ? [`Package: libc6\nStatus: install ok installed\nVersion: ${libc6}\n`] : [],
			];
			await writeFile(join(root, "var", "lib", "dpkg", "status"), status.join("\n"));
			let script = ["set -eu", `R=${root}`, ...layerGlibcCheck(), "echo built"].join("\n");
			let done = spawnSync("/bin/sh", ["-c", script], { encoding: "utf8" });
			return [done.status, done.stdout, done.stderr];
		};
		expect(await built(glibc)).toEqual([0, "built\n", ""]);
		expect(await built("2.44-1ubuntu1")).toEqual([
			1,
			"",
			`chopin: the microVMs' Ubuntu layer has libc6 2.44-1ubuntu1, and this chopin's C toolchain is for libc6 ${glibc}. Update chopin.\n`,
		]);
		expect((await built())[2]).toContain("has libc6 (none)");
	},
);

test("what the build makes in the image is the agent's to read and not to write; the layer it unpacks keeps its own modes, and the image it writes to /out is the connector's to remove", () => {
	let lines = buildScript(RECIPE, USER, LAYER).split("\n");
	let at = (pattern: RegExp) => lines.findIndex(line => pattern.test(line));
	let umask = lines.flatMap((line, index) => line.startsWith("umask ") ? [[index, line]] : []);
	// The guest runs with umask 000: fsck.erofs, run as an ordinary user, narrows the layer's modes by it.
	expect(umask.map(([, line]) => line)).toEqual(["umask 022", "umask 000"]);
	let [[restricted], [opened]] = umask as [number, string][];
	expect(at(/fsck\.erofs/)).toBeLessThan(restricted!);
	for (
		let pattern of [
			/\/in\/toolchain/,
			/mkdir -p "\$A\/node" "\$A\/sys" "\$A\/bin"/,
			/ca-certificates\.crt"$/,
			/npm install -g \/install-from\/agent\.tgz/,
			/\$R\/home\/agent/,
		]
	) {
		expect(at(pattern)).toBeGreaterThan(restricted!);
		expect(at(pattern)).toBeLessThan(opened!);
	}
	expect(lines[opened! + 1]).toMatch(/mkfs\.erofs.* \/out\/image\.erofs/);
	// What a guest writes in: /work for its clones, and the account's home.
	expect(lines).toContain('mkdir -p "$R/work" && chmod 1777 "$R/work"');
	expect(lines).toContain('mkdir -p "$R/home/agent" && chmod 1777 "$R/home/agent"');
	expect(lines.slice(0, restricted).some(line => line.includes("$A"))).toBe(false);
});

/** Whether this host has the dpkg programs the build runs, as the layer has them. */
const hasDpkg = spawnSync("sh", ["-c", "command -v dpkg-deb && command -v dpkg"]).status === 0;

test.skipIf(process.platform === "win32" || !hasDpkg)(
	"the C toolchain is recorded in the image's dpkg database as dpkg records what it installs, and the layer's own records are where dpkg reads them, so dpkg --audit finds nothing",
	async () => {
		let root = await mkdtemp(join(scratch, "dpkg-"));
		let admin = join(root, "var", "lib", "dpkg");
		let toolchain = join(root, "toolchain");
		let arch = spawnSync("dpkg", ["--print-architecture"], { encoding: "utf8" }).stdout.trim();
		await mkdir(join(admin, "info"), { recursive: true });
		await mkdir(toolchain);
		await writeFile(join(admin, "info", "format"), "1\n");
		let stanza = (name: string, more = "") =>
			`Package: ${name}\nStatus: install ok installed\nVersion: 1\nArchitecture: ${arch}\nMaintainer: t <t@example.com>\nDescription: ${name}\n${more}`;
		// A layer's own package that is Multi-Arch: same, with its records under its bare name.
		await writeFile(join(admin, "status"), stanza("liblayer1", "Multi-Arch: same\n"));
		for (let suffix of ["list", "md5sums", "shlibs"]) {
			await writeFile(join(admin, "info", `liblayer1.${suffix}`), "");
		}
		await writeFile(join(admin, "info", "liblayer1.list"), "/.\n/usr\n");
		let deb = async (name: string, more: string) => {
			let tree = join(root, "trees", name);
			await mkdir(join(tree, "DEBIAN"), { recursive: true });
			await mkdir(join(tree, "usr", "share", name), { recursive: true });
			await writeFile(join(tree, "usr", "share", name, "file"), `${name}\n`);
			let sum = new Bun.CryptoHasher("md5").update(`${name}\n`).digest("hex");
			await writeFile(join(tree, "DEBIAN", "md5sums"), `${sum}  usr/share/${name}/file\n`);
			await writeFile(
				join(tree, "DEBIAN", "control"),
				stanza(name, more).replace("Status: install ok installed\n", ""),
			);
			expect(
				spawnSync("dpkg-deb", [
					"--root-owner-group",
					"--build",
					tree,
					join(toolchain, `${name}.deb`),
				]).status,
			).toBe(0);
		};
		await deb("cc", "");
		await deb("libcc1", "Multi-Arch: same\n");
		let script = ["set -eu", ...dpkgRecords()].join("\n").replaceAll(
			"/in/toolchain/",
			`${toolchain}/`,
		);
		let done = spawnSync("/bin/sh", ["-c", `umask 022; ${script}`], {
			encoding: "utf8",
			env: { ...process.env, R: root },
		});
		expect([done.status, done.stderr]).toEqual([0, ""]);
		expect((await readdir(join(admin, "info"))).toSorted()).toEqual([
			"cc.list",
			"cc.md5sums",
			"format",
			`libcc1:${arch}.list`,
			`libcc1:${arch}.md5sums`,
			`liblayer1:${arch}.list`,
			`liblayer1:${arch}.md5sums`,
			`liblayer1:${arch}.shlibs`,
		]);
		expect((await readFile(join(admin, "info", `libcc1:${arch}.list`), "utf8")).trim().split("\n"))
			.toEqual([
				"/.",
				"/usr",
				"/usr/share",
				"/usr/share/libcc1",
				"/usr/share/libcc1/file",
			]);
		expect(await readFile(join(root, "usr", "share", "cc", "file"), "utf8")).toBe("cc\n");
		expect((await stat(join(admin, "info", "cc.list"))).mode & 0o777).toBe(0o644);
		let audit = spawnSync("dpkg", [`--admindir=${admin}`, "--audit"], { encoding: "utf8" });
		expect([audit.status, audit.stdout, audit.stderr]).toEqual([0, "", ""]);
		// A database the build can't read stops it, though the last command of the pipe that reads it succeeds.
		if (process.getuid?.() !== 0) {
			await chmod(join(admin, "status"), 0o200);
			let stopped = spawnSync("/bin/sh", ["-c", `umask 022; ${script} && echo recorded`], {
				encoding: "utf8",
				env: { ...process.env, R: root },
			});
			await chmod(join(admin, "status"), 0o644);
			expect(stopped.status).not.toBe(0);
			expect(stopped.stdout).not.toContain("recorded");
		}
	},
);

test("a pinned package is fetched from the archive, then Launchpad's copy of the file, then the archive's snapshot", () => {
	// The archive deletes a version an update supersedes, and the snapshot service often answers 503
	// under load: Launchpad keeps every file the archive ever published.
	expect(packageSources({
		name: "libexample-dev",
		version: "1.2-3ubuntu0.1",
		path: "pool/main/e/example/libexample-dev_1.2-3ubuntu0.1_amd64.deb",
		sha256: "0".repeat(64),
		snapshot: "20260101T000000Z",
	})).toEqual([
		"https://archive.ubuntu.com/ubuntu/pool/main/e/example/libexample-dev_1.2-3ubuntu0.1_amd64.deb",
		"https://launchpad.net/ubuntu/+archive/primary/+files/libexample-dev_1.2-3ubuntu0.1_amd64.deb",
		"https://snapshot.ubuntu.com/ubuntu/20260101T000000Z/pool/main/e/example/libexample-dev_1.2-3ubuntu0.1_amd64.deb",
	]);
});

test("a pinned package the archive has removed is fetched first from where Launchpad's librarian keeps it", () => {
	// Neither the archive's 404 nor Launchpad's redirect to its librarian stands in the way.
	expect(
		packageSources({
			name: "libexample1",
			version: "1.2-3ubuntu0.1",
			path: "pool/main/e/example/libexample1_1.2-3ubuntu0.1_amd64.deb",
			sha256: "0".repeat(64),
			librarian: 812345678,
		})[0],
	).toBe("https://launchpadlibrarian.net/812345678/libexample1_1.2-3ubuntu0.1_amd64.deb");
	// Each pinned version the archive has removed says where the librarian keeps it.
	let removed = [...GUEST_PACKAGES, ...TOOLCHAIN_PACKAGES, ...BUILD_PACKAGES]
		.filter(item => item.librarian !== undefined)
		.map(item => item.path.slice(item.path.lastIndexOf("/") + 1));
	expect([...new Set(removed)].sort()).toEqual([
		"git_2.53.0-1ubuntu1.1_amd64.deb",
		"libc-dev-bin_2.43-2ubuntu2.3_amd64.deb",
		"libc6-dev_2.43-2ubuntu2.3_amd64.deb",
		"libexpat1_2.7.4-1ubuntu0.3_amd64.deb",
		"libnghttp2-14_1.68.0-2ubuntu0.2_amd64.deb",
	]);
});

describe("builtInRecipe and buildScript for curl-installed Atomic", () => {
	test("atomic-acp installs the native Atomic binary via curl and links it relatively alongside atomic-acp", () => {
		let recipe = builtInRecipe("atomic-acp");
		expect(recipe).toBeDefined();
		expect(recipe!.programs).toEqual(["atomic-acp", "atomic"]);
		expect(recipe!.install[0]).toContain("bastani-inc/atomic/main/install.sh");
		expect(recipe!.install[0]).toContain("--ref 0.10.30");
		expect(recipe!.install[1]).toBe(
			'ln -sfn ../atomic/current/atomic "$npm_config_prefix/bin/atomic"',
		);
		expect(recipe!.install[2]).toBe("npm install -g @bastani/atomic-acp@0.0.29");
		let script = buildScript(recipe!, USER, LAYER);
		expect(script).toContain('CURL_CA_BUNDLE="$A/ca-certificates.crt"');
	});
});

describe("powershellWord quoting", () => {
	test("powershellWord quotes commas, --, --%, and Unicode single quotes", () => {
		expect(powershellWord("a,b")).toBe("'a,b'");
		expect(powershellWord("--")).toBe("'--'");
		expect(powershellWord("--%")).toBe("'--%'");
		expect(powershellWord("a\u2018b\u2019c\u201ad\u201be")).toBe(
			"'a\u2018\u2018b\u2019\u2019c\u201a\u201ad\u201b\u201be'",
		);
	});
});
