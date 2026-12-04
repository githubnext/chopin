import { describe, expect, it } from "bun:test";

import { GitHubError } from "../github/client";
import { MemoryStorage } from "../storage/memory/adapter";
import { AllowedTeams, TEAM_RECHECK_MS } from "./teams";

import type { AllowedTeam } from "./config";
import type { GitHubTeamIds } from "../github/client";
import type { Lease } from "../storage/model";

const CORE: AllowedTeam = { organization: "octo-org", slug: "core" };
const OPS: AllowedTeam = { organization: "octo-org", slug: "ops" };
const BOUND: GitHubTeamIds = { organizationId: 1001, teamId: 2001 };
const SQUAT: GitHubTeamIds = { organizationId: 1001, teamId: 2099 };

/** One storage, an App whose answer about every slug is `named`, and processes started on them. */
async function world() {
	let storage = new MemoryStorage();
	let lease: Lease = (await storage.leases.acquire("writer", "test", 60_000))!;
	let state = {
		now: 0,
		named: BOUND as GitHubTeamIds | null | undefined | GitHubError,
		asked: 0,
		logged: [] as Array<{ level: string; message: string }>,
	};
	let log = (level: string) => (message: string) => state.logged.push({ level, message });
	let start = (teams: AllowedTeam[] = [CORE]) =>
		new AllowedTeams(teams, {
			app: {
				team: async () => {
					state.asked++;
					await Bun.sleep(0);
					if (state.named instanceof GitHubError) throw state.named;
					return state.named;
				},
			},
			store: storage.allowedTeams,
			lease: () => lease,
			clock: () => state.now,
			log: { info: log("info"), warn: log("warn"), error: log("error") },
		});
	let logged = (level: string) => state.logged.filter(entry => entry.level === level);
	return { storage, state, start, logged };
}

describe("allowed teams", () => {
	it("binds an entry to the team its slug names at first use, and keeps that team across a restart", async () => {
		let { storage, state, start, logged } = await world();
		expect(await start().ids(CORE)).toEqual(BOUND);
		expect(await storage.allowedTeams.list()).toMatchObject([{ entry: "octo-org/core", ...BOUND }]);

		// The team is renamed and someone makes a team with its old slug; Chopin restarts.
		state.named = SQUAT;
		expect(await start().ids(CORE)).toBeUndefined();
		expect(await storage.allowedTeams.list()).toMatchObject([{ entry: "octo-org/core", ...BOUND }]);
		expect(logged("error")).toHaveLength(1);
		expect(logged("error")[0]!.message).toContain(
			"octo-org/core in GITHUB_ALLOWED_TEAMS now names team 2099 of organization 1001, not team "
				+ "2001 of organization 1001, which it was bound to; it admits nobody",
		);
	});

	it("admits nobody through an entry while its slug names another team, and again once it names its own", async () => {
		let { state, start, logged } = await world();
		let teams = start();
		expect(await teams.ids(CORE)).toEqual(BOUND);

		state.named = SQUAT;
		state.now += TEAM_RECHECK_MS - 1;
		expect(await teams.ids(CORE)).toEqual(BOUND);
		state.now += 1;
		expect(await teams.ids(CORE)).toBeUndefined();
		expect(logged("error")).toHaveLength(1);

		state.named = BOUND;
		state.now += TEAM_RECHECK_MS;
		expect(await teams.ids(CORE)).toEqual(BOUND);
	});

	it("keeps answering with a renamed team while its old slug names none", async () => {
		let { state, start, logged } = await world();
		let teams = start();
		await teams.ids(CORE);
		state.named = null;
		state.now += TEAM_RECHECK_MS;
		expect(await teams.ids(CORE)).toEqual(BOUND);
		expect(logged("warn").map(entry => entry.message)).toEqual([
			"chopin: octo-org/core in GITHUB_ALLOWED_TEAMS names no team now; it admits the members of "
			+ "team 2001 of organization 1001, which it was bound to, while that team exists. If the "
			+ "team was renamed, list its new slug.",
		]);
	});

	it("never binds a slug that names no team, and asks about it again later", async () => {
		let { storage, state, start } = await world();
		let teams = start();
		state.named = null;
		expect(await teams.ids(CORE)).toBeUndefined();
		expect(await storage.allowedTeams.list()).toEqual([]);

		state.named = BOUND;
		state.now += TEAM_RECHECK_MS;
		expect(await teams.ids(CORE)).toEqual(BOUND);
	});

	it("can't tell an unbound entry while the App can't say, and keeps a bound one's team", async () => {
		let { storage, state, start } = await world();
		let teams = start();
		for (let named of [undefined, new GitHubError("GitHub API is unavailable")]) {
			state.named = named;
			await expect(teams.ids(CORE)).rejects.toMatchObject({ status: 503 });
		}
		expect(await storage.allowedTeams.list()).toEqual([]);

		state.named = BOUND;
		expect(await teams.ids(CORE)).toEqual(BOUND);
		state.named = new GitHubError("GitHub API is unavailable");
		state.now += TEAM_RECHECK_MS;
		expect(await teams.ids(CORE)).toEqual(BOUND);
	});

	it("asks the App once however many ask at once, and once per interval after", async () => {
		let { state, start } = await world();
		let teams = start();
		expect(await Promise.all(Array.from({ length: 5 }, () => teams.ids(CORE)))).toEqual(
			Array(5).fill(BOUND),
		);
		expect(state.asked).toBe(1);
		state.now += TEAM_RECHECK_MS - 1;
		await teams.ids(CORE);
		expect(state.asked).toBe(1);
		state.now += 1;
		await teams.ids(CORE);
		expect(state.asked).toBe(2);
	});

	it("forgets the team of an entry GITHUB_ALLOWED_TEAMS no longer lists, so it can be bound anew", async () => {
		let { storage, state, start } = await world();
		await start([CORE]).ids(CORE);
		await start([OPS]).ids(OPS);
		expect((await storage.allowedTeams.list()).map(team => team.entry)).toEqual(["octo-org/ops"]);

		// Put back after its team was replaced on purpose: it takes the team its slug names now.
		state.named = SQUAT;
		expect(await start([CORE, OPS]).ids(CORE)).toEqual(SQUAT);
	});

	it("binds each listed entry when Chopin starts, before anyone signs in", async () => {
		let { storage, state, start } = await world();
		await start([CORE, OPS]).sync();
		expect((await storage.allowedTeams.list()).map(team => team.entry)).toEqual([
			"octo-org/core",
			"octo-org/ops",
		]);
		expect(state.asked).toBe(2);
	});

	it("forgets at startup the team of an entry taken out, even when no entry is left, so a replaced team is bound when it is put back", async () => {
		let { storage, state, start } = await world();
		await start([CORE]).sync();
		await start([]).sync();
		expect(await storage.allowedTeams.list()).toEqual([]);

		state.named = SQUAT;
		let teams = start([CORE]);
		await teams.sync();
		expect(await teams.ids(CORE)).toEqual(SQUAT);
	});

	it("tries again at its next read to forget what it couldn't", async () => {
		let { storage, start, logged } = await world();
		await start([CORE]).sync();
		let forget = storage.allowedTeams.forget.bind(storage.allowedTeams);
		storage.allowedTeams.forget = async () => {
			throw new Error("storage is unavailable");
		};
		let teams = start([]);
		await teams.sync();
		expect(await storage.allowedTeams.list()).toHaveLength(1);
		expect(logged("warn").map(entry => entry.message)).toEqual([
			"chopin: couldn't forget the team bound to octo-org/core -",
		]);
		storage.allowedTeams.forget = forget;
		await teams.sync();
		expect(await storage.allowedTeams.list()).toEqual([]);
	});

	it("warns when a bound team's slug can't be checked, and keeps its team meanwhile", async () => {
		let { state, start, logged } = await world();
		let teams = start();
		await teams.sync();
		state.named = new GitHubError("GitHub API is unavailable");
		state.now += TEAM_RECHECK_MS;
		expect(await teams.ids(CORE)).toEqual(BOUND);
		expect(logged("warn").map(entry => entry.message)).toEqual([
			"chopin: couldn't check which team octo-org/core in GITHUB_ALLOWED_TEAMS names now; it "
			+ "admits the members of team 2001 of organization 1001, which it was bound to, until it can -",
		]);
	});

	it("says loudly at every check that a listed slug naming no team is unbound, and binds the team first made with it", async () => {
		let { state, start, logged } = await world();
		let teams = start();
		state.named = null;
		await teams.sync();
		state.now += TEAM_RECHECK_MS;
		expect(await teams.ids(CORE)).toBeUndefined();
		expect(logged("error").map(entry => entry.message)).toEqual(
			Array(2).fill(
				"chopin: octo-org/core in GITHUB_ALLOWED_TEAMS names no team, so it admits nobody, and a "
					+ "team made with that slug later would be bound to it. Check the slug in the team's URL.",
			),
		);
		state.named = SQUAT;
		state.now += TEAM_RECHECK_MS;
		expect(await teams.ids(CORE)).toEqual(SQUAT);
	});

	it("knows no entry it wasn't given", async () => {
		let { state, start } = await world();
		expect(await start([CORE]).ids(OPS)).toBeUndefined();
		expect(state.asked).toBe(0);
	});
});
