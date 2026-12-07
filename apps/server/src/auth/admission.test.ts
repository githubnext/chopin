import { describe, expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";

import { GitHubAppClient } from "../github/app";
import { GitHubClient, GitHubError } from "../github/client";
import { MemoryStorage } from "../storage/memory/adapter";
import { configured } from "../testing/config";
import { Admission, AdmissionDenied } from "./admission";
import { AllowedTeams } from "./teams";

import type { AllowedTeam, AuthConfig } from "./config";
import type {
	GitHub,
	GitHubOrganizationMembership,
	GitHubTeamIds,
	GitHubTeamMembership,
	GitHubUser,
} from "../github/client";

const BASE: AuthConfig = {
	origin: "https://chopin.test",
	appSlug: "chopin-test",
	clientId: "client-id",
	clientSecret: "client-secret",
	encryptionKey: new Uint8Array(32),
};

class GitHubBoundary {
	userCalls: string[] = [];
	membershipCalls: Array<{ token: string; organization: string }> = [];
	invalidated: string[] = [];
	userValue: GitHubUser = { id: "U_octocat", login: "OctoCat", avatarUrl: "avatar" };
	userFailure: GitHubError | undefined;
	memberships = new Map<string, GitHubOrganizationMembership | GitHubError | undefined>();
	teamCalls: string[] = [];
	/** By `organizationId/teamId/login`. */
	teams = new Map<string, GitHubTeamMembership | GitHubError | undefined>();

	async user(token: string): Promise<GitHubUser> {
		this.userCalls.push(token);
		if (this.userFailure) throw this.userFailure;
		return this.userValue;
	}

	async organizationMembership(
		token: string,
		organization: string,
	): Promise<GitHubOrganizationMembership | undefined> {
		this.membershipCalls.push({ token, organization });
		let value = this.memberships.get(organization);
		if (value instanceof GitHubError) throw value;
		return value;
	}

	async teamMembership(
		_token: string,
		team: GitHubTeamIds,
		login: string,
	): Promise<GitHubTeamMembership | undefined> {
		let key = `${team.organizationId}/${team.teamId}/${login}`;
		this.teamCalls.push(key);
		let value = this.teams.get(key);
		if (value instanceof GitHubError) throw value;
		return value;
	}

	invalidate(token: string): void {
		this.invalidated.push(token);
	}
}

function github(boundary: GitHubBoundary): GitHub {
	return boundary as unknown as GitHub;
}

const CORE: AllowedTeam = { organization: "octo-org", slug: "core" };
const OPS: AllowedTeam = { organization: "octo-org", slug: "ops" };
/** The teams the App says `octo-org/core` and `octo-org/ops` name. */
const NAMED: Record<string, GitHubTeamIds> = {
	"octo-org/core": { organizationId: 1001, teamId: 2001 },
	"octo-org/ops": { organizationId: 1001, teamId: 2002 },
};

/** `Admission` with `config`'s teams bound to the ids `named` gives them, in storage of its own. */
async function admitting(
	config: AuthConfig,
	boundary: GitHubBoundary,
	options: { named?: Record<string, GitHubTeamIds | null>; clock?: () => number } = {},
) {
	let storage = new MemoryStorage();
	let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
	let named = options.named ?? NAMED;
	let teams = new AllowedTeams(config.allowedTeams ?? [], {
		app: { team: async (organization, slug) => named[`${organization}/${slug}`] ?? null },
		store: storage.allowedTeams,
		lease: () => lease,
		log: { info() {}, warn() {}, error() {} },
	});
	return new Admission(config, github(boundary), options.clock, teams);
}

describe("instance admission", () => {
	it("allows an explicit username without querying configured organizations", async () => {
		let boundary = new GitHubBoundary();
		let admission = new Admission({
			...BASE,
			allowedUsers: new Set(["octocat"]),
			allowedOrganizations: new Set(["githubnext"]),
		}, github(boundary));

		expect(await admission.user("token")).toEqual(boundary.userValue);
		expect(boundary.membershipCalls).toEqual([]);
	});

	it("allows active membership in any organization and denies pending or absent membership", async () => {
		let boundary = new GitHubBoundary();
		boundary.memberships.set("first-org", undefined);
		boundary.memberships.set("githubnext", { state: "active", role: "member" });
		let admission = new Admission({
			...BASE,
			allowedOrganizations: new Set(["first-org", "githubnext"]),
		}, github(boundary));

		expect(await admission.user("member")).toEqual(boundary.userValue);
		expect(boundary.membershipCalls.map(value => value.organization)).toEqual([
			"first-org",
			"githubnext",
		]);

		let deniedBoundary = new GitHubBoundary();
		deniedBoundary.memberships.set("githubnext", { state: "pending", role: "member" });
		let denied = new Admission({
			...BASE,
			allowedOrganizations: new Set(["githubnext"]),
		}, github(deniedBoundary));
		await expect(denied.user("pending")).rejects.toBeInstanceOf(AdmissionDenied);

		let billingBoundary = new GitHubBoundary();
		billingBoundary.memberships.set("githubnext", {
			state: "active",
			role: "billing_manager",
		});
		let billing = new Admission({
			...BASE,
			allowedOrganizations: new Set(["githubnext"]),
		}, github(billingBoundary));
		await expect(billing.user("billing")).rejects.toBeInstanceOf(AdmissionDenied);
	});

	it("accepts a later positive result but fails closed when membership cannot be verified", async () => {
		let boundary = new GitHubBoundary();
		boundary.memberships.set("unavailable", new GitHubError("blocked", 403));
		boundary.memberships.set("githubnext", { state: "active", role: "admin" });
		let admitted = new Admission({
			...BASE,
			allowedOrganizations: new Set(["unavailable", "githubnext"]),
		}, github(boundary));
		expect(await admitted.user("token")).toEqual(boundary.userValue);

		let unavailable = new Admission({
			...BASE,
			allowedOrganizations: new Set(["unavailable"]),
		}, github(boundary));
		await expect(unavailable.user("other-token")).rejects.toMatchObject({ status: 503 });
	});

	it("coalesces and caches decisions without retaining provider failures", async () => {
		let now = 0;
		let boundary = new GitHubBoundary();
		boundary.memberships.set("githubnext", { state: "active", role: "member" });
		let admission = new Admission(
			{
				...BASE,
				allowedOrganizations: new Set(["githubnext"]),
			},
			github(boundary),
			() => now,
		);

		await Promise.all([admission.user("token"), admission.user("token")]);
		expect(boundary.userCalls).toEqual(["token"]);
		expect(boundary.membershipCalls).toHaveLength(1);
		now = 29_999;
		await admission.user("token");
		expect(boundary.userCalls).toHaveLength(1);
		now = 30_000;
		await admission.user("token");
		expect(boundary.userCalls).toHaveLength(2);

		admission.invalidate("token");
		await admission.user("token");
		expect(boundary.invalidated).toEqual(["token"]);
		expect(boundary.userCalls).toHaveLength(3);

		// Distinct tokens keep isolated cache entries when one is invalidated.
		await admission.user("token-a");
		await admission.user("token-b");
		admission.invalidate("token-a");
		await admission.user("token-b");
		await admission.user("token-a");
		expect(boundary.userCalls.filter(value => value === "token-b")).toHaveLength(1);
		expect(boundary.userCalls.filter(value => value === "token-a")).toHaveLength(2);

		boundary.userFailure = new GitHubError("temporary", 502);
		await expect(admission.user("failing")).rejects.toMatchObject({ status: 503 });
		await expect(admission.user("failing")).rejects.toMatchObject({ status: 503 });
		expect(boundary.userCalls.filter(value => value === "failing")).toHaveLength(2);
	});

	it("preserves invalid-credential failures and skips checks when unrestricted", async () => {
		let boundary = new GitHubBoundary();
		let unrestricted = new Admission(BASE, github(boundary));
		expect(await unrestricted.allowed("unused", "U_octocat")).toBe(true);
		expect(boundary.userCalls).toEqual([]);

		boundary.userFailure = new GitHubError("bad credentials", 401);
		await expect(unrestricted.user("bad")).rejects.toMatchObject({ status: 401 });
	});
});

describe("team admission", () => {
	it("admits an active member of an allowed team without asking about the rest of its organization", async () => {
		let boundary = new GitHubBoundary();
		boundary.teams.set("1001/2001/OctoCat", { state: "active", role: "member" });
		let admission = await admitting({ ...BASE, allowedTeams: [CORE] }, boundary);

		expect(admission.restricted).toBe(true);
		expect(await admission.user("member")).toEqual(boundary.userValue);
		expect(boundary.teamCalls).toEqual(["1001/2001/OctoCat"]);
		expect(boundary.membershipCalls).toEqual([]);

		let outsider = new GitHubBoundary();
		outsider.memberships.set("octo-org", { state: "active", role: "member" });
		let elsewhere = await admitting({ ...BASE, allowedTeams: [CORE] }, outsider);
		await expect(elsewhere.user("outsider")).rejects.toBeInstanceOf(AdmissionDenied);
		expect(outsider.membershipCalls).toEqual([]);
	});

	it("admits a team's maintainer, and never a pending membership (A2)", async () => {
		let boundary = new GitHubBoundary();
		boundary.teams.set("1001/2001/OctoCat", { state: "active", role: "maintainer" });
		let admission = await admitting({ ...BASE, allowedTeams: [CORE] }, boundary);
		expect(await admission.user("maintainer")).toEqual(boundary.userValue);

		for (let role of ["member", "maintainer"] as const) {
			let invited = new GitHubBoundary();
			invited.teams.set("1001/2001/OctoCat", { state: "pending", role });
			let pending = await admitting({ ...BASE, allowedTeams: [CORE] }, invited);
			await expect(pending.user(`pending-${role}`)).rejects.toBeInstanceOf(AdmissionDenied);
		}
	});

	it("admits a team member only in a role GitHub gives a team's members", async () => {
		let boundary = new GitHubBoundary();
		boundary.teams.set("1001/2001/OctoCat", {
			state: "active",
			role: "admin",
		} as unknown as GitHubTeamMembership);
		let admission = await admitting({ ...BASE, allowedTeams: [CORE] }, boundary);
		await expect(admission.user("admin")).rejects.toBeInstanceOf(AdmissionDenied);
	});

	it("admits nobody through a listed slug once it names a team made after the entry was bound (M-C1)", async () => {
		let boundary = new GitHubBoundary();
		boundary.teams.set("1001/2099/OctoCat", { state: "active", role: "maintainer" });
		let storage = new MemoryStorage();
		let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
		await storage.allowedTeams.bind(lease, {
			entry: "octo-org/core",
			...NAMED["octo-org/core"]!,
			boundAt: new Date(0),
		});
		let errors: string[] = [];
		let teams = new AllowedTeams([CORE], {
			app: { team: async () => ({ organizationId: 1001, teamId: 2099 }) },
			store: storage.allowedTeams,
			lease: () => lease,
			log: { info() {}, warn() {}, error: message => errors.push(message) },
		});
		let admission = new Admission(
			{ ...BASE, allowedTeams: [CORE] },
			github(boundary),
			Date.now,
			teams,
		);
		await expect(admission.user("squatter")).rejects.toBeInstanceOf(AdmissionDenied);
		expect(boundary.teamCalls).toEqual([]);
		expect(errors).toHaveLength(1);
	});

	it("asks about no team for a listed user", async () => {
		let boundary = new GitHubBoundary();
		boundary.teams.set("1001/2001/OctoCat", new GitHubError("must not be asked", 500));
		let admission = await admitting(
			{ ...BASE, allowedUsers: new Set(["octocat"]), allowedTeams: [CORE] },
			boundary,
		);
		expect(await admission.user("listed")).toEqual(boundary.userValue);
		expect(boundary.teamCalls).toEqual([]);
	});

	it("passes on GitHub refusing the token from a team lookup", async () => {
		let boundary = new GitHubBoundary();
		boundary.teams.set("1001/2001/OctoCat", new GitHubError("bad credentials", 401));
		boundary.teams.set("1001/2002/OctoCat", { state: "active", role: "member" });
		let admission = await admitting({ ...BASE, allowedTeams: [CORE, OPS] }, boundary);
		await expect(admission.user("expired")).rejects.toMatchObject({ status: 401 });
	});

	it("admits nobody through a slug that names no team, and can't say through one the App can't read", async () => {
		let boundary = new GitHubBoundary();
		let unnamed = await admitting({ ...BASE, allowedTeams: [CORE] }, boundary, { named: {} });
		await expect(unnamed.user("unnamed")).rejects.toBeInstanceOf(AdmissionDenied);

		let storage = new MemoryStorage();
		let teams = new AllowedTeams([CORE], {
			app: { team: async () => undefined },
			store: storage.allowedTeams,
			log: { info() {}, warn() {}, error() {} },
		});
		let config = { ...BASE, allowedOrganizations: new Set(["octo-org"]), allowedTeams: [CORE] };
		let unsure = new Admission(config, github(boundary), Date.now, teams);
		await expect(unsure.user("unsure")).rejects.toMatchObject({ status: 503 });
		boundary.memberships.set("octo-org", { state: "active", role: "member" });
		expect(await unsure.user("member")).toEqual(boundary.userValue);
	});

	/**
	 * A1 and A3 over every combination of a listed user, one allowed organization and two allowed
	 * teams: admitted exactly when the list, an active organization membership or an active team
	 * membership admits; otherwise unavailable when a lookup failed, else denied.
	 */
	it("admits exactly whom a list, an organization or a team admits, and no lookup error decides (A1, A3)", async () => {
		type Answer = "absent" | "pending" | "active" | "error";
		const ANSWERS: Answer[] = ["absent", "pending", "active", "error"];
		let organization = (answer: Answer) =>
			answer === "absent"
				? undefined
				: answer === "error"
				? new GitHubError("App permission not accepted", 403)
				: { state: answer, role: "member" } as const;
		let team = (answer: Answer) =>
			answer === "absent"
				? undefined
				: answer === "error"
				? new GitHubError("GitHub API is unavailable", 502)
				: { state: answer, role: "member" } as const;
		let cases = 0;
		for (let listed of [false, true]) {
			for (let org of ANSWERS) {
				for (let core of ANSWERS) {
					for (let ops of ANSWERS) {
						let boundary = new GitHubBoundary();
						boundary.memberships.set("octo-org", organization(org));
						boundary.teams.set("1001/2001/OctoCat", team(core));
						boundary.teams.set("1001/2002/OctoCat", team(ops));
						let admission = await admitting({
							...BASE,
							...(listed ? { allowedUsers: new Set(["octocat"]) } : {}),
							allowedOrganizations: new Set(["octo-org"]),
							allowedTeams: [CORE, OPS],
						}, boundary);
						let outcome = await admission.user("token").then(
							() => "admitted",
							(err: unknown) =>
								err instanceof AdmissionDenied
									? "denied"
									: err instanceof GitHubError && err.status === 503
									? "unavailable"
									: `failed: ${String(err)}`,
						);
						let admitted = listed || org === "active" || core === "active" || ops === "active";
						let failed = org === "error" || core === "error" || ops === "error";
						expect({ listed, org, core, ops, outcome }).toEqual({
							listed,
							org,
							core,
							ops,
							outcome: admitted ? "admitted" : failed ? "unavailable" : "denied",
						});
						cases++;
					}
				}
			}
		}
		expect(cases).toBe(128);
	});

	it("lets a removal from the team take effect once the 30-second decision lapses (A4)", async () => {
		let now = 0;
		let boundary = new GitHubBoundary();
		boundary.teams.set("1001/2001/OctoCat", { state: "active", role: "member" });
		let admission = await admitting({ ...BASE, allowedTeams: [CORE] }, boundary, {
			clock: () => now,
		});
		expect(await admission.allowed("token", "U_octocat")).toBe(true);

		now = 1_000;
		boundary.teams.set("1001/2001/OctoCat", undefined);
		now = 29_999;
		expect(await admission.allowed("token", "U_octocat")).toBe(true);
		now = 30_000;
		expect(await admission.allowed("token", "U_octocat")).toBe(false);
	});
});

/**
 * Cases written as GITHUB_ALLOWED_USERS, GITHUB_ALLOWED_ORGANIZATIONS and GITHUB_ALLOWED_TEAMS, the
 * teams the entries were bound to, and GitHub's answers, run through the configuration, the GitHub
 * client, the App and `Admission` as they run. A service that admits whom Chopin admits runs the
 * same file byte for byte, so keep it as it is and change it only where Chopin's answer changes.
 */
type AdmissionCase = {
	name: string;
	users: string;
	organizations: string;
	teams: string;
	login: string;
	github: Record<string, { status: number; body?: unknown }>;
	expect: "allowed" | "denied" | "unavailable" | "unauthenticated";
};

let shared = await Bun.file(new URL("./admission-cases.json", import.meta.url)).json() as {
	teams: Record<string, { organization: number; team: number }>;
	cases: AdmissionCase[];
};
let appKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey
	.export({ type: "pkcs8", format: "pem" })
	.toString();

/** GitHub as `given` says it answers, with an App installed on every organization. */
function answering(given: AdmissionCase) {
	return async (input: string | URL | Request, init?: RequestInit) => {
		let path = new URL(String(input)).pathname;
		let method = init?.method ?? "GET";
		if (path === "/user") {
			return Response.json({ node_id: "U_case", login: given.login, avatar_url: "" });
		}
		if (method === "DELETE" && path === "/installation/token") {
			return new Response(null, { status: 204 });
		}
		if (method === "POST" && path === "/app/installations/77/access_tokens") {
			return Response.json({
				token: "ghs_case",
				expires_at: "2026-11-12T13:00:00Z",
				permissions: { members: "read" },
			}, { status: 201 });
		}
		if (/^\/orgs\/[^/]+\/installation$/.test(path)) {
			return Response.json({ id: 77, suspended_at: null, permissions: { members: "read" } });
		}
		let answer = given.github[path];
		let slug = /^\/orgs\/([^/]+\/)teams\/([^/]+)$/.exec(path);
		let bound = slug && shared.teams[`${slug[1]}${slug[2]}`];
		if (!answer && bound) {
			return Response.json({ id: bound.team, organization: { id: bound.organization } });
		}
		if (!answer) return Response.json({ message: "Not Found" }, { status: 404 });
		if (answer.body === undefined) return new Response(null, { status: answer.status });
		return typeof answer.body === "string"
			? new Response(answer.body, { status: answer.status })
			: Response.json(answer.body, { status: answer.status });
	};
}

describe("the shared admission cases", () => {
	for (let given of shared.cases) {
		it(given.name, async () => {
			let config = configured({
				GITHUB_ALLOWED_USERS: given.users,
				GITHUB_ALLOWED_ORGANIZATIONS: given.organizations,
				GITHUB_ALLOWED_TEAMS: given.teams,
				GITHUB_APP_ID: "4242",
				GITHUB_APP_PRIVATE_KEY: appKey,
			}).auth;
			let fetch = answering(given);
			let storage = new MemoryStorage();
			let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
			for (let [entry, ids] of Object.entries(shared.teams)) {
				await storage.allowedTeams.bind(lease, {
					entry,
					organizationId: ids.organization,
					teamId: ids.team,
					boundAt: new Date(0),
				});
			}
			let teams = new AllowedTeams(config.allowedTeams ?? [], {
				app: new GitHubAppClient(config.app!, { fetch, api: "https://api.test" }),
				store: storage.allowedTeams,
				lease: () => lease,
				log: { info() {}, warn() {}, error() {} },
			});
			let client = new GitHubClient({ endpoints: { api: "https://api.test" }, fetch });
			let outcome = await new Admission(config, client, Date.now, teams).user("ghu_case").then(
				() => "allowed",
				(err: unknown) =>
					err instanceof AdmissionDenied
						? "denied"
						: err instanceof GitHubError && err.status === 503
						? "unavailable"
						: err instanceof GitHubError && err.status === 401
						? "unauthenticated"
						: `failed: ${String(err)}`,
			);
			expect(outcome).toBe(given.expect);
		});
	}
	it("holds a case of each outcome", () => {
		expect(new Set(shared.cases.map(given => given.expect))).toEqual(
			new Set(["allowed", "denied", "unavailable", "unauthenticated"]),
		);
	});
});
