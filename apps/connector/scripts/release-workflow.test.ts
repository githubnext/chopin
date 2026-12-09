import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { binaryName, TARGETS } from "./build-binaries";
import { guestToolsAsset } from "./build-guest-tools";

/**
 * The release workflow publishes what people install, so its gates are checked here: actionlint
 * when it is installed, and the properties a careless edit could drop without a lint error.
 */
let path = join(import.meta.dir, "../../../.github/workflows/release-cli.yml");

type Step = {
	name?: string;
	uses?: string;
	run?: string;
	"working-directory"?: string;
	with?: Record<string, unknown>;
	env?: Record<string, string>;
};
type Job = {
	needs?: string | string[];
	if?: string;
	"runs-on": string;
	environment?: string | { name: string };
	permissions?: Record<string, string>;
	steps: Step[];
};
type Workflow = {
	on: {
		push?: { tags?: string[]; branches?: string[] };
		workflow_dispatch?: { inputs?: Record<string, { required?: boolean }> };
	};
	permissions?: Record<string, string>;
	jobs: Record<string, Job>;
};

let source = await Bun.file(path).text();
let workflow = Bun.YAML.parse(source) as Workflow;
let { build, defender, sbom, preflight, publish } = workflow.jobs;
let script = (job: Job) => job.steps.map(step => step.run ?? "").join("\n");
let uses = (job: Job, action: string) =>
	job.steps.filter(step => step.uses?.startsWith(`${action}@`));

let actionlint = Bun.which("actionlint");
/** The standby purge's release asset: a Windows guest runs it from its tools disk before its memory is saved. */
const STANDBY_PURGE = "chopin-standby-purge-windows-x64.exe";
/** What a Linux guest's tools disk holds, which the pool image build unpacks onto that disk. */
const GUEST_TOOLS = guestToolsAsset("linux", "x64");
/** What a Windows guest's FAT32 tools disk holds at its root. */
const WINDOWS_GUEST_TOOLS = guestToolsAsset("windows", "x64");
test.skipIf(!actionlint)("passes actionlint", () => {
	let result = Bun.spawnSync([actionlint!, path], { stdout: "pipe", stderr: "pipe" });
	expect(result.stdout.toString() + result.stderr.toString()).toBe("");
	expect(result.exitCode).toBe(0);
});

describe("the CLI release workflow", () => {
	test("runs for cli-v* tags, or as a dry run for a version", () => {
		expect(workflow.on.push).toEqual({ tags: ["cli-v*"] });
		expect(workflow.on.workflow_dispatch?.inputs?.version?.required).toBe(true);
	});

	test("pins every action to a full commit SHA, with its version in a comment", () => {
		let all = Object.values(workflow.jobs).flatMap(job => job.steps).filter(step => step.uses);
		expect(all.length).toBeGreaterThan(0);
		for (let step of all) expect(step.uses).toMatch(/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/);
		// The parsed YAML drops comments, so the version comments are read from the source.
		let lines = source.split("\n").filter(line => /^\s*(- )?uses:/.test(line));
		expect(lines).toHaveLength(all.length);
		for (let line of lines) {
			expect(line).toMatch(/^\s*(- )?uses: [\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
		}
	});

	test("grants write access only to the publish job", () => {
		expect(workflow.permissions).toEqual({});
		expect(build.permissions).toEqual({ contents: "read" });
		expect(workflow.jobs["session-helper"]!.permissions).toEqual({ contents: "read" });
		expect(defender.permissions).toEqual({});
		expect(sbom.permissions).toEqual({ contents: "read" });
		expect(preflight.permissions).toEqual({ actions: "read", contents: "read" });
		expect(publish.permissions).toEqual({
			contents: "write",
			"id-token": "write",
			attestations: "write",
		});
	});

	test("runs no third-party action in a job that can write", () => {
		let writers = Object.values(workflow.jobs).filter(job =>
			Object.values(job.permissions ?? {}).includes("write")
		);
		expect(writers).toEqual([publish]);
		for (let job of writers) {
			for (let step of job.steps.filter(step => step.uses)) {
				expect(step.uses).toStartWith("actions/");
			}
		}
		expect(publish.steps.map(step => step.uses?.split("@")[0]).filter(Boolean)).toEqual([
			"actions/download-artifact",
			"actions/attest-build-provenance",
		]);
	});

	test("builds every binary from a tag that matches the package version", () => {
		expect(script(build)).toContain("apps/connector/package.json");
		expect(script(build)).toContain("build:binaries");
		expect(script(build)).toContain("sha256sum");
		expect(script(build)).toContain("checksums.txt");
		expect(uses(build, "actions/upload-artifact")).toHaveLength(1);
	});

	test("scans each Windows binary with updated Microsoft Defender signatures", () => {
		expect(defender["runs-on"]).toBe("windows-latest");
		expect(defender.needs).toBe("build");
		let scan = script(defender);
		expect(scan).toContain("checksums.txt");
		expect(scan).toContain("-SignatureUpdate");
		expect(scan).toContain("MpCmdRun");
		expect(scan).toContain("-Scan -ScanType 3 -File");
		// The programs the Windows binary carries for its setup are scanned as the files they are too.
		expect(defender.steps.some(step => step.with?.name === "windows-programs")).toBe(true);
		expect(scan).toContain("$binaries += $programs");
		// So are the programs a Windows guest runs from its tools disk: this release's chopin and
		// standby purge, and the pinned Node, out of the archive once it matches checksums.txt.
		let tools = scan.indexOf(`release/${WINDOWS_GUEST_TOOLS}`);
		expect(tools).toBeGreaterThan(-1);
		expect(scan.indexOf("Expand-Archive", tools)).toBeGreaterThan(tools);
		expect(scan).toContain("$binaries += $toolPrograms");
		expect(scan.indexOf("$binaries += $toolPrograms")).toBeLessThan(
			scan.indexOf("-Scan -ScanType 3"),
		);
	});

	test("publishes only from a tag, after the scan, the SBOMs, the preflight and a person's approval", () => {
		expect(publish.needs).toEqual(["build", "defender", "sbom", "preflight"]);
		expect(publish.if).toBe("github.event_name == 'push'");
		expect(publish.environment).toBe("chopin-cli-release");
	});

	test("checks the approval environment before publishing, with read access only", () => {
		expect(preflight.if).toBe("github.event_name == 'push'");
		expect(preflight.needs).toBeUndefined();
		expect(preflight.permissions).toEqual({ actions: "read", contents: "read" });
		expect(preflight.steps.every(step => !step.uses)).toBe(true);
	});

	test("verifies the assets, then attests every binary before the release", () => {
		let [attest] = uses(publish, "actions/attest-build-provenance");
		expect(attest?.with?.["subject-path"]).toBe(
			[
				...TARGETS.map(target => `release/${binaryName(target)}`),
				`release/${STANDBY_PURGE}`,
				`release/${GUEST_TOOLS}`,
				`release/${WINDOWS_GUEST_TOOLS}`,
			].join("\n"),
		);
		let steps = publish.steps.map(step => step.uses ?? step.run ?? "");
		let verify = steps.findIndex(step => step.includes("sha256sum --check"));
		let release = steps.findIndex(step => step.includes("gh release create"));
		expect(verify).toBeGreaterThan(-1);
		expect(steps.findIndex(step => step.startsWith("actions/attest"))).toBeGreaterThan(verify);
		expect(release).toBeGreaterThan(steps.findIndex(step => step.startsWith("actions/attest")));
	});

	test("keeps SBOMs of the build, audited for secrets, from a read-only job", () => {
		expect(sbom.needs).toBe("build");
		expect(sbom.if).toBeUndefined();
		let steps = sbom.steps.map(step => step.uses ?? step.run ?? "");
		let download = steps.findIndex(step => step.startsWith("actions/download-artifact@"));
		let verify = steps.findIndex(step => step.includes("sha256sum --check"));
		let generate = sbom.steps.flatMap((step, index) =>
			step.uses?.startsWith("anchore/sbom-action@") ? [index] : []
		);
		let audit = steps.findIndex(step => step.includes("PRIVATE KEY"));
		let upload = steps.findIndex(step => step.startsWith("actions/upload-artifact@"));
		expect(download).toBeGreaterThan(-1);
		expect(verify).toBeGreaterThan(download);
		expect(generate.map(index => sbom.steps[index].with?.format)).toEqual([
			"spdx-json",
			"cyclonedx-json",
		]);
		expect(Math.min(...generate)).toBeGreaterThan(verify);
		// The SBOMs are uploaded only once the audit has passed.
		for (let index of generate) {
			expect(sbom.steps[index].with?.["upload-artifact"]).toBe(false);
			expect(sbom.steps[index].with?.["upload-release-assets"]).toBe(false);
		}
		expect(audit).toBeGreaterThan(Math.max(...generate));
		expect(upload).toBeGreaterThan(audit);
		expect(sbom.steps[upload].with?.path).toBe("sbom.spdx.json\nsbom.cdx.json");
	});

	test("releases the five binaries, the standby purge, the guest tools, checksums.txt and both install scripts", () => {
		let create = publish.steps.find(step => step.run?.includes("gh release create"))?.run ?? "";
		expect(create).toContain('"cli-v$VERSION"');
		for (let target of TARGETS) expect(create).toContain(`release/${binaryName(target)}`);
		for (
			let file of [
				STANDBY_PURGE,
				GUEST_TOOLS,
				WINDOWS_GUEST_TOOLS,
				"checksums.txt",
				"install.sh",
				"install.ps1",
			]
		) {
			expect(create).toContain(`release/${file}`);
		}
	});

	test("builds the standby purge on Windows beside the session helper, and lists it in checksums.txt with the binaries", () => {
		let helper = workflow.jobs["session-helper"]!;
		expect(
			helper.steps.some(step =>
				step.run === "cargo build --locked --release"
				&& step["working-directory"] === "apps/standby-purge"
			),
		).toBe(true);
		expect(helper.steps.some(step => step.with?.name === "windows-guest-tools")).toBe(true);
		expect(build.steps.some(step => step.with?.name === "windows-guest-tools")).toBe(true);
		let collect = build.steps.find(step => step.run?.includes("checksums.txt"))?.run ?? "";
		expect(collect.indexOf(`release/${STANDBY_PURGE}`)).toBeGreaterThan(-1);
		expect(collect.indexOf(`release/${STANDBY_PURGE}`)).toBeLessThan(collect.indexOf("sha256sum"));
	});

	test("builds the guest tools from the release's commit, runs their launcher and Atomic on their own Node, and lists them in checksums.txt", () => {
		let steps = build.steps.map(step => step.run ?? "");
		let built = steps.findIndex(step =>
			step.trim() === "bun run --cwd apps/connector build:guest-tools"
		);
		let checked = steps.findIndex(step =>
			step.includes(`apps/connector/dist/${GUEST_TOOLS}`) && step.includes("--self-check")
			&& step.includes("runBlueprintBuild")
		);
		let collect = steps.findIndex(step => step.includes("checksums.txt"));
		expect(built).toBeGreaterThan(
			steps.findIndex(step => step.includes("bun install --frozen-lockfile")),
		);
		expect(checked).toBeGreaterThan(built);
		expect(collect).toBeGreaterThan(checked);
		// The tools' own Node runs them, not the runner's.
		expect(steps[checked]).toContain(
			'"$tools/node/bin/node" "$tools/guest/launcher.mjs" --self-check',
		);
		expect(steps[collect].indexOf(`release/${GUEST_TOOLS}`)).toBeGreaterThan(-1);
		expect(steps[collect].indexOf(`release/${GUEST_TOOLS}`)).toBeLessThan(
			steps[collect].indexOf("sha256sum"),
		);
	});

	test("builds the Windows guest tools from this release's chopin and standby purge, checks what they hold, and lists them in checksums.txt", () => {
		let steps = build.steps.map(step => step.run ?? "");
		let binaries = steps.findIndex(step => step.includes("build:binaries"));
		let built = steps.findIndex(step =>
			step.includes("build:guest-tools windows")
			&& step.includes("apps/connector/dist/chopin-windows-x64.exe")
			&& step.includes("windows-guest-tools/chopin-standby-purge.exe")
		);
		let checked = steps.findIndex(step =>
			step.includes(`apps/connector/dist/${WINDOWS_GUEST_TOOLS}`) && step.includes("manifest.json")
		);
		let collect = steps.findIndex(step => step.includes("checksums.txt"));
		expect(built).toBeGreaterThan(binaries);
		expect(checked).toBeGreaterThan(built);
		expect(collect).toBeGreaterThan(checked);
		// The archive's chopin and purge are this release's own, byte for byte, by the manifest.
		for (let name of ["chopin.exe", "chopin-standby-purge.exe", "node/node.exe"]) {
			expect(steps[checked]).toContain(name);
		}
		expect(steps[collect].indexOf(`release/${WINDOWS_GUEST_TOOLS}`)).toBeGreaterThan(-1);
		expect(steps[collect].indexOf(`release/${WINDOWS_GUEST_TOOLS}`)).toBeLessThan(
			steps[collect].indexOf("sha256sum"),
		);
	});
});

/**
 * GitHub creates an environment that a job names but that does not exist, with no protection, so
 * the preflight job must refuse a missing or unprotected chopin-cli-release. Its script runs here
 * against a fake API that answers as GitHub does for the environment as it is configured.
 */
describe("the release preflight", () => {
	let environment = {
		name: "chopin-cli-release",
		can_admins_bypass: true,
		deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
		protection_rules: [
			{
				type: "required_reviewers",
				prevent_self_review: false,
				reviewers: [{ type: "User", reviewer: { login: "lavaman131", id: 57336517 } }],
			},
			{ type: "branch_policy" },
		],
	};
	let tagPolicy = { total_count: 1, branch_policies: [{ name: "cli-v*", type: "tag" }] };
	let settings = "https://github.com/githubnext/chopin/settings/environments";

	/** Runs the preflight step against an API that serves these responses, or 404 for undefined. */
	async function check(responses: { environment?: unknown; policies?: unknown; status?: number }) {
		let base = "/repos/githubnext/chopin/environments/chopin-cli-release";
		let server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				if (request.headers.get("authorization") !== "Bearer job-token") {
					return Response.json({ message: "Bad credentials" }, { status: 401 });
				}
				if (responses.status) return Response.json({}, { status: responses.status });
				let path = new URL(request.url).pathname;
				let body = path === base
					? responses.environment
					: path === `${base}/deployment-branch-policies`
					? responses.policies
					: undefined;
				return body === undefined
					? Response.json({ message: "Not Found" }, { status: 404 })
					: Response.json(body);
			},
		});
		try {
			let [step] = preflight.steps;
			let child = Bun.spawn(["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", step.run!], {
				env: {
					PATH: process.env.PATH,
					...step.env,
					GH_TOKEN: "job-token",
					GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
					GITHUB_SERVER_URL: "https://github.com",
					GITHUB_REPOSITORY: "githubnext/chopin",
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			let [stdout, stderr, code] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			return { code, output: stdout + stderr };
		} finally {
			server.stop(true);
		}
	}

	test("passes when reviewers are required and only cli-v* tags may deploy", async () => {
		let result = await check({ environment, policies: tagPolicy });
		expect(result.output).not.toContain("::error::");
		expect(result.code).toBe(0);
	});

	test("fails when the environment does not exist", async () => {
		let result = await check({});
		expect(result.code).not.toBe(0);
		expect(result.output).toContain("::error::The chopin-cli-release environment does not exist");
		expect(result.output).toContain(settings);
	});

	test("fails when the environment cannot be read", async () => {
		let result = await check({ status: 403 });
		expect(result.code).not.toBe(0);
		expect(result.output).toContain("::error::Could not read the chopin-cli-release environment");
	});

	test("fails without a required reviewer", async () => {
		for (
			let rules of [
				[{ type: "branch_policy" }],
				[{ type: "required_reviewers", reviewers: [] }, { type: "branch_policy" }],
			]
		) {
			let result = await check({
				environment: { ...environment, protection_rules: rules },
				policies: tagPolicy,
			});
			expect(result.code).not.toBe(0);
			expect(result.output).toContain("has no required reviewers");
			expect(result.output).toContain(settings);
		}
	});

	test("fails unless deployments are limited to the cli-v* tag", async () => {
		for (
			let [branchPolicy, policies] of [
				[null, tagPolicy],
				[{ protected_branches: true, custom_branch_policies: false }, tagPolicy],
				[environment.deployment_branch_policy, { total_count: 0, branch_policies: [] }],
				[environment.deployment_branch_policy, {
					total_count: 1,
					branch_policies: [{ name: "cli-v*", type: "branch" }],
				}],
				[environment.deployment_branch_policy, {
					total_count: 2,
					branch_policies: [{ name: "cli-v*", type: "tag" }, { name: "main", type: "branch" }],
				}],
				[environment.deployment_branch_policy, {
					total_count: 1,
					branch_policies: [{ name: "*", type: "tag" }],
				}],
				[environment.deployment_branch_policy, {
					total_count: 2,
					branch_policies: [{ name: "cli-v*", type: "tag" }],
				}],
			] as const
		) {
			let result = await check({
				environment: { ...environment, deployment_branch_policy: branchPolicy },
				policies,
			});
			expect(result.code).not.toBe(0);
			expect(result.output).toContain("cli-v*");
			expect(result.output).toContain(settings);
		}
	});
});

describe("the release preflight's tag check", () => {
	let tagged = "a".repeat(40);
	let main = "b".repeat(40);
	let protect = {
		id: 7,
		target: "tag",
		enforcement: "active",
		conditions: { ref_name: { include: ["refs/tags/cli-v*"], exclude: [] } },
		rules: [{ type: "deletion" }, { type: "update" }, { type: "non_fast_forward" }],
	};
	let onMain = { status: "ahead", ahead_by: 2, behind_by: 0 };

	/**
	 * Runs the tag check against an API that serves these tag rulesets and this comparison with main. `listed`
	 * replaces the list of rulesets, `detail` the answer for any one ruleset, and `main` the answer for main.
	 */
	async function checkTag(
		responses: {
			rulesets?: unknown[];
			listed?: unknown;
			detail?: unknown;
			main?: unknown;
			compare?: unknown;
			status?: number;
		},
	) {
		let base = "/repos/githubnext/chopin";
		let rulesets = responses.rulesets ?? [];
		let requested: string[] = [];
		let server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(request) {
				if (request.headers.get("authorization") !== "Bearer job-token") {
					return Response.json({ message: "Bad credentials" }, { status: 401 });
				}
				if (responses.status) return Response.json({}, { status: responses.status });
				let url = new URL(request.url);
				let path = url.pathname;
				requested.push(path);
				if (path === `${base}/rulesets` && url.searchParams.get("targets") === "tag") {
					return Response.json(
						responses.listed ?? rulesets.map(ruleset => {
							let { id, enforcement } = ruleset as { id: number; enforcement: string };
							return { id, enforcement, target: "tag" };
						}),
					);
				}
				let detail = /^\/repos\/githubnext\/chopin\/rulesets\/(\d+)$/.exec(path);
				if (detail && responses.detail !== undefined) return Response.json(responses.detail);
				let ruleset = detail
					&& rulesets.find(each => (each as { id: number }).id === Number(detail![1]));
				if (ruleset) return Response.json(ruleset);
				if (path === `${base}/git/ref/heads/main`) {
					return Response.json(
						responses.main ?? { ref: "refs/heads/main", object: { type: "commit", sha: main } },
					);
				}
				if (path === `${base}/compare/${tagged}...${main}` && responses.compare) {
					return Response.json(responses.compare);
				}
				return Response.json({ message: "Not Found" }, { status: 404 });
			},
		});
		try {
			let step = preflight.steps.find(each => each.name?.startsWith("Require cli-v* tags"))!;
			let child = Bun.spawn(["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", step.run!], {
				env: {
					PATH: process.env.PATH,
					...step.env,
					GH_TOKEN: "job-token",
					GITHUB_API_URL: `http://127.0.0.1:${server.port}`,
					GITHUB_REPOSITORY: "githubnext/chopin",
					GITHUB_SHA: tagged,
					GITHUB_REF_NAME: "cli-v9.9.9",
				},
				stdout: "pipe",
				stderr: "pipe",
			});
			let [stdout, stderr, code] = await Promise.all([
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
				child.exited,
			]);
			return { code, output: stdout + stderr, requested };
		} finally {
			server.stop(true);
		}
	}

	test("passes when an active ruleset keeps cli-v* tags from moving and main contains the tagged commit", async () => {
		for (let compare of [onMain, { status: "identical", ahead_by: 0, behind_by: 0 }]) {
			let result = await checkTag({ rulesets: [protect], compare });
			expect(result.output).not.toContain("::error::");
			expect(result.code).toBe(0);
		}
	});

	test("fails unless an active tag ruleset on cli-v* blocks both moving and deleting the tags", async () => {
		for (
			let rulesets of [
				[],
				[{ ...protect, enforcement: "disabled" }],
				[{ ...protect, rules: [{ type: "deletion" }] }],
				[{ ...protect, rules: [{ type: "update" }] }],
				[{ ...protect, conditions: { ref_name: { include: ["refs/tags/v*"], exclude: [] } } }],
			]
		) {
			let result = await checkTag({ rulesets, compare: onMain });
			expect(result.code).not.toBe(0);
			expect(result.output).toContain(
				"::error::No active tag ruleset on refs/tags/cli-v* blocks moving and deleting the tags",
			);
		}
	});

	test("fails when a ruleset listed as active doesn't protect every cli-v* tag by its own answer, or the answer is malformed", async () => {
		let listed = [{ id: 7, enforcement: "active", target: "tag" }];
		let named = { ref_name: { include: ["refs/tags/cli-v*"] } };
		for (
			let detail of [
				{ ...protect, enforcement: "disabled" },
				{ ...protect, enforcement: "evaluate" },
				{ ...protect, target: "branch" },
				{
					...protect,
					conditions: { ref_name: { ...named.ref_name, exclude: ["refs/tags/cli-v9*"] } },
				},
				{ ...protect, conditions: named },
				{ ...protect, conditions: { ref_name: { ...named.ref_name, exclude: null } } },
				{ ...protect, conditions: null },
				{ ...protect, rules: null },
				"not a ruleset",
			]
		) {
			let result = await checkTag({ listed, detail, compare: onMain });
			expect(result.code).not.toBe(0);
			expect(result.output).toContain(
				"::error::No active tag ruleset on refs/tags/cli-v* blocks moving and deleting the tags",
			);
		}
	});

	test("fails before comparing when GitHub's answer for main doesn't name branch main and a commit", async () => {
		for (
			let answer of [
				{ ref: "refs/heads/release", object: { type: "commit", sha: main } },
				{ ref: "refs/heads/main", object: { type: "tag", sha: main } },
				{ ref: "refs/heads/main", object: { type: "commit", sha: "../../rulesets" } },
				{ ref: "refs/heads/main" },
				[{ ref: "refs/heads/main", object: { type: "commit", sha: main } }],
			]
		) {
			let result = await checkTag({ rulesets: [protect], main: answer, compare: onMain });
			expect(result.code).not.toBe(0);
			expect(result.output).toContain(
				"::error::GitHub's answer for main doesn't name branch main and a commit.",
			);
			expect(result.requested.some(path => path.includes("/compare/"))).toBe(false);
		}
	});

	test("fails when main doesn't contain the tagged commit", async () => {
		for (
			let compare of [{ status: "diverged", ahead_by: 2, behind_by: 1 }, {
				status: "behind",
				ahead_by: 0,
				behind_by: 3,
			}]
		) {
			let result = await checkTag({ rulesets: [protect], compare });
			expect(result.code).not.toBe(0);
			expect(result.output).toContain(
				`::error::cli-v9.9.9 is on ${tagged}, which main doesn't contain (${compare.status})`,
			);
		}
	});

	test("fails when the rulesets or main cannot be read", async () => {
		let unreadable = await checkTag({ status: 403 });
		expect(unreadable.code).not.toBe(0);
		expect(unreadable.output).toContain(
			"::error::Could not read the repository's tag rulesets (HTTP 403).",
		);
		let noCompare = await checkTag({ rulesets: [protect] });
		expect(noCompare.code).not.toBe(0);
		expect(noCompare.output).toContain(
			`::error::Could not compare cli-v9.9.9's commit ${tagged} with main (HTTP 404).`,
		);
	});
});
